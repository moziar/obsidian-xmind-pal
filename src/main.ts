import { Plugin, TFile, debounce, moment } from 'obsidian';
import { XMindViewerSettingTab } from './settings';
import { registerXMindCodeBlock } from './xmind-codeblock';
import { registerXMindComment } from './xmind-comment';
import { setLocale, t } from './i18n';

export interface XMindViewerSettings {
	defaultProperty: string;
	renderMode: 'online' | 'thumbnail';
	region: 'global' | 'cn';
	viewerHeight: number;
	showToolbar: 'hidden' | 'always' | 'hover';
	doubleClickOpen: boolean;
	autoFitSparse: boolean;
	language: 'auto' | 'en' | 'zh';
	preloadViewer: boolean;
}

export const DEFAULT_SETTINGS: XMindViewerSettings = {
	defaultProperty: 'xmind',
	renderMode: 'thumbnail',
	region: 'global',
	viewerHeight: 500,
	showToolbar: 'always',
	doubleClickOpen: true,
	autoFitSparse: true,
	language: 'auto',
	preloadViewer: true,
};

interface FileCacheEntry {
	data: ArrayBuffer;
	mtime: number;
}

interface ThumbnailCacheEntry {
	/** Data URI of the raw thumbnail image (no canvas re-encode). */
	url: string;
	mtime: number;
	/** Natural pixel width of the source image, used to size the <img>. */
	width: number;
	/** Natural pixel height of the source image, used to size the <img>. */
	height: number;
	/**
	 * The viewerHeight setting the canvas was drawn for. A cached entry may
	 * only be reused when the viewer height is unchanged — reusing an entry
	 * drawn for another height would distort the image.
	 */
	viewerHeight: number;
	/**
	 * Auto-fit shrink fraction for sparse maps (0–1 of the CSS-fit size),
	 * derived from content.json (v = leaf rows, h = depth). null when the
	 * map exceeds the thresholds or content.json is missing/unparsable.
	 */
	fitScale: number | null;
}

export default class XMindViewerPlugin extends Plugin {
	settings: XMindViewerSettings;
	private fileCache: Map<string, FileCacheEntry> = new Map();
	private readonly MAX_FILE_CACHE = 20;
	private thumbnailCache: Map<string, ThumbnailCacheEntry> = new Map();
	private readonly MAX_THUMBNAIL_CACHE = 20;
	private preloadHandle: number | null = null;
	private preloadIframe: HTMLIFrameElement | null = null;
	/** Re-render callbacks of live viewer instances (code blocks + comments). */
	private viewerRerenderers: Set<() => void> = new Set();
	// Coalesce rapid setting changes (e.g. typing in a text field) into a
	// single re-render pass; trailing edge only so the last value wins.
	private readonly debouncedRerenderViewers = debounce(() => {
		for (const rerender of [...this.viewerRerenderers]) {
			rerender();
		}
	}, 500, true);

	async onload() {
		await this.loadSettings();

		this.applyLocale();

		this.addSettingTab(new XMindViewerSettingTab(this.app, this));

		registerXMindCodeBlock(this);
		registerXMindComment(this);

		this.addCommand({
			id: 'insert-xmind-codeblock',
			name: t('command.insertCodeblock'),
			editorCallback: (editor) => {
				editor.replaceSelection('```xmind-pal\n```');
			},
		});

		this.addCommand({
			id: 'insert-xmind-comment',
			name: t('command.insertComment'),
			editorCallback: (editor) => {
				editor.replaceSelection('%%xmind-pal%%');
			},
		});

		// Preload the XMind embed-viewer page so browser caches its JS/HTML/CSS.
		// First-view latency is dominated by iframe resource download; this brings
		// every subsequent file close to "already loaded" speed. The hidden
		// iframe also warms DNS/TLS to the embed service, so no separate
		// <link rel="preconnect"> is needed.
		if (this.settings.preloadViewer && this.settings.renderMode === 'online') {
			// If Obsidian has finished starting up (e.g. plugin enabled manually
			// from settings after launch), preload immediately — idle scheduling
			// may be delayed by background work and leave the first preview blank.
			// During startup, defer to an idle slot to avoid competing for resources.
			if (this.app.workspace.layoutReady) {
				this.preloadViewer();
			} else {
				this.schedulePreloadViewer();
			}
		}

		// Invalidate file cache when xmind files change
		this.registerEvent(this.app.vault.on('modify', (file) => {
			if (file instanceof TFile && file.extension === 'xmind') {
				this.fileCache.delete(file.path);
				this.invalidateThumbnail(file.path);
			}
		}));
		this.registerEvent(this.app.vault.on('delete', (file) => {
			if (file instanceof TFile && file.extension === 'xmind') {
				this.fileCache.delete(file.path);
				this.invalidateThumbnail(file.path);
			}
		}));
		this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
			if (file instanceof TFile && file.extension === 'xmind') {
				this.fileCache.delete(oldPath);
				this.fileCache.delete(file.path);
				this.invalidateThumbnail(oldPath);
				this.invalidateThumbnail(file.path);
			}
		}));
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData()) as XMindViewerSettings;
		// Migration: viewerHeight was a CSS string ('500px') before the slider
		// control; coerce legacy values to a plain number within range.
		if (typeof this.settings.viewerHeight === 'string') {
			this.settings.viewerHeight = parseInt(this.settings.viewerHeight, 10) || DEFAULT_SETTINGS.viewerHeight;
		}
		this.settings.viewerHeight = Math.min(700, Math.max(200, this.settings.viewerHeight));
		// Migration: showToolbar was a boolean toggle before the dropdown;
		// map true → always, false → hidden.
		if (typeof this.settings.showToolbar === 'boolean') {
			this.settings.showToolbar = this.settings.showToolbar ? 'always' : 'hidden';
		}
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	/**
	 * Apply the configured language to the i18n module.
	 * 'auto' follows Obsidian's locale (via moment.locale()), otherwise the
	 * explicitly selected language is used.
	 */
	applyLocale(): void {
		const lang = this.settings.language;
		if (lang === 'auto') {
			setLocale(moment.locale());
		} else {
			setLocale(lang);
		}
	}

	/**
	 * Register a live viewer's re-render callback. Called when settings
	 * change so already-rendered viewers pick up the new configuration.
	 * Returns an unregister function; the viewer must call it on unload to
	 * avoid rendering into detached DOM.
	 */
	registerViewerRerender(rerender: () => void): () => void {
		this.viewerRerenderers.add(rerender);
		return () => {
			this.viewerRerenderers.delete(rerender);
		};
	}

	/** Re-render all live viewers (debounced) with the current settings. */
	rerenderViewers(): void {
		this.debouncedRerenderViewers();
	}

	/**
	 * Schedule a preload of the XMind embed-viewer page during an idle slot,
	 * so it doesn't compete with Obsidian's own startup work. Falls back to a
	 * 2s timeout in case no idle slot arrives (e.g. busy vault on launch).
	 */
	schedulePreloadViewer(): void {
		this.clearPreload();
		const run = () => {
			this.preloadHandle = null;
			this.preloadViewer();
		};
		// requestIdleCallback may never fire if the main thread stays busy;
		// the timeout ensures we eventually preload.
		type WindowWithIdle = Window & {
			requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
			cancelIdleCallback?: (handle: number) => void;
		};
		const win = window as WindowWithIdle;
		if (typeof win.requestIdleCallback === 'function') {
			this.preloadHandle = win.requestIdleCallback(run, { timeout: 2000 });
		} else {
			this.preloadHandle = window.setTimeout(run, 2000);
		}
	}

	/**
	 * Create a hidden iframe pointing at the XMind embed-viewer page for the
	 * current region. The iframe loads no file — its only purpose is to make
	 * the browser download and cache the page's JS/HTML/CSS so that the first
	 * real viewer instance is fast.
	 */
	private preloadViewer(): void {
		if (this.preloadIframe) return;
		const domain = this.settings.region === 'cn' ? 'https://www.xmind.cn' : 'https://www.xmind.app';
		const iframe = createEl('iframe');
		iframe.setCssProps({ display: 'none' });
		iframe.setAttribute('aria-hidden', 'true');
		iframe.setAttribute('tabindex', '-1');
		iframe.src = `${domain}/embed-viewer`;
		document.body.appendChild(iframe);
		this.preloadIframe = iframe;
	}

	clearPreload(): void {
		if (this.preloadHandle !== null) {
			type WindowWithIdle = Window & {
				cancelIdleCallback?: (handle: number) => void;
			};
			const win = window as WindowWithIdle;
			if (typeof win.cancelIdleCallback === 'function') {
				win.cancelIdleCallback(this.preloadHandle);
			} else {
				window.clearTimeout(this.preloadHandle);
			}
			this.preloadHandle = null;
		}
		if (this.preloadIframe) {
			this.preloadIframe.remove();
			this.preloadIframe = null;
		}
	}

	onunload(): void {
		this.clearPreload();
		this.debouncedRerenderViewers.cancel();
	}

	/**
	 * Read an .xmind file as ArrayBuffer (cached).
	 *
	 * `force` bypasses the cache and re-reads from disk — used by the
	 * toolbar refresh button, which must pick up external edits (e.g. the
	 * file was re-saved by the XMind app) that Obsidian's vault events
	 * may not have detected yet.
	 */
	async readXmindFile(file: TFile, force = false): Promise<ArrayBuffer> {
		if (!force) {
			const cached = this.fileCache.get(file.path);
			if (cached && cached.mtime === file.stat.mtime) {
				return cached.data;
			}
		}

		const data = await this.app.vault.readBinary(file);

		// Enforce an LRU-like size cap so opening many different files in one
		// session doesn't grow memory without bound.
		while (this.fileCache.size >= this.MAX_FILE_CACHE) {
			for (const oldest of this.fileCache.keys()) {
				this.fileCache.delete(oldest);
				break;
			}
		}
		this.fileCache.set(file.path, { data, mtime: file.stat.mtime });
		return data;
	}

	/**
	 * Look up a cached thumbnail data URI for `file`.
	 *
	 * Returns the cache entry when a fresh entry exists, or null when the
	 * cache misses. On miss the caller is responsible for producing the
	 * thumbnail and calling `registerThumbnail`. Stale entries (mtime
	 * mismatch) are evicted eagerly.
	 *
	 * The cache stores data URIs (not blob URLs), so there is no lifecycle
	 * management needed — data URIs are self-contained strings that never
	 * expire. This is critical for Obsidian's image Lightbox, which creates
	 * a new <img> and re-loads the same src when the user clicks.
	 */
	lookupThumbnail(file: TFile): ThumbnailCacheEntry | null {
		const entry = this.thumbnailCache.get(file.path);
		if (!entry) return null;
		if (entry.mtime !== file.stat.mtime) {
			this.thumbnailCache.delete(file.path);
			return null;
		}
		return entry;
	}

	/**
	 * Register a freshly produced thumbnail data URI in the cache, with the
	 * image's natural pixel dimensions, the viewer height it was drawn for
	 * and the auto-fit shrink fraction. LRU-evicts older entries when the
	 * cap is reached.
	 */
	registerThumbnail(file: TFile, url: string, width: number, height: number, viewerHeight: number, fitScale: number | null = null): void {
		// Replace any stale entry for this path (should normally be absent).
		this.thumbnailCache.delete(file.path);

		while (this.thumbnailCache.size >= this.MAX_THUMBNAIL_CACHE) {
			for (const oldest of this.thumbnailCache.keys()) {
				this.thumbnailCache.delete(oldest);
				break;
			}
		}

		this.thumbnailCache.set(file.path, {
			url,
			mtime: file.stat.mtime,
			width,
			height,
			viewerHeight,
			fitScale,
		});
	}

	/**
	 * Drop a cached thumbnail — used when the underlying file changes,
	 * is deleted, is renamed, or when the refresh button forces a
	 * slow-path re-render.
	 */
	invalidateThumbnail(path: string): void {
		this.thumbnailCache.delete(path);
	}
}
