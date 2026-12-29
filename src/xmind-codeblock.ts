import { App, MarkdownPostProcessorContext, MarkdownRenderChild, Notice, TFile, debounce, setIcon } from 'obsidian';
import XMindViewerPlugin from './main';
import { FullscreenThumbnailModal } from './fullscreen-modal';
import { renderOnline } from './xmind-online';
import { renderThumbnail, getThumbnailEntry } from './xmind-thumbnail';
import { t } from './i18n';

export function registerXMindCodeBlock(plugin: XMindViewerPlugin): void {
	plugin.registerMarkdownCodeBlockProcessor('xmind-pal', async (source, el, ctx) => {
		const container = el.createDiv({ cls: 'xmind-viewer-container' });

		const child = new MarkdownRenderChild(container);
		let cleanup: (() => void) | undefined;
		let unregister: (() => void) | undefined;
		// Monotonic token bumped on every re-render and on unload, so an
		// in-flight stale render can't paint into DOM that a newer render
		// (or unload) already replaced.
		let renderSeq = 0;

		const render = (): Promise<void> => {
			const seq = ++renderSeq;
			container.empty();
			return processXMindBlock(plugin, source, container, ctx, (makeCleanup) => {
				cleanup?.();
				cleanup = makeCleanup();
			}, () => seq !== renderSeq).catch((e) => {
				if (seq !== renderSeq) return;
				showError(container, t('error.renderFailed', { message: e instanceof Error ? e.message : String(e) }));
			});
		};

		child.onunload = () => {
			renderSeq++;
			cleanup?.();
			cleanup = undefined;
			unregister?.();
		};
		ctx.addChild(child);

		unregister = plugin.registerViewerRerender(() => void render());

		await render();
	});
}

export async function processXMindBlock(
	plugin: XMindViewerPlugin,
	source: string,
	container: HTMLElement,
	ctx: MarkdownPostProcessorContext,
	setCleanup: (makeCleanup: () => (() => void)) => void,
	isStale?: () => boolean
): Promise<void> {
	const sourcePath = ctx.sourcePath;

	// Split the block source into per-block parameters and the file source.
	// `height: N` overrides the global viewer height for this embed only.
	// The match is unanchored so it also works inline — e.g. single-line
	// comments like `%%xmind-pal ![[a.xmind]] height: 200%%` — and the
	// matched fragment is stripped from the line before it re-joins the
	// file source (property:/file:/link/bare property name).
	let heightOverride: number | null = null;
	const sourceLines: string[] = [];
	for (const rawLine of source.split('\n')) {
		let line = rawLine.trim();
		const heightMatch = line.match(/\bheight:\s*(\S+)/i);
		if (heightMatch) {
			heightOverride = parseBlockHeight(heightMatch[1]);
			line = line.replace(heightMatch[0], '').trim();
			if (!line) continue;
		}
		sourceLines.push(line);
	}
	const content = sourceLines.join('\n').trim();

	// Determine the file link source
	let fileLink: string | null = null;

	if (content === '') {
		// Empty → use default property from settings
		fileLink = getPropertyLink(plugin, sourcePath, plugin.settings.defaultProperty);
	} else if (content.startsWith('property:')) {
		// property: name
		const propertyName = content.slice('property:'.length).trim();
		fileLink = getPropertyLink(plugin, sourcePath, propertyName);
	} else if (content.startsWith('![[') || content.startsWith('[[')) {
		// Direct file link: ![[file.xmind]] or [[file.xmind]]
		fileLink = extractFileLink(content);
	} else if (content.startsWith('file:')) {
		// file: path
		const fileValue = content.slice('file:'.length).trim();
		fileLink = extractFileLink(fileValue) || fileValue;
	} else {
		// Otherwise → treat as a property name
		fileLink = getPropertyLink(plugin, sourcePath, content);
	}

	if (!fileLink) {
		if (content === '') {
			showError(container, t('error.propertyNotFound', { name: plugin.settings.defaultProperty }));
		} else if (content.startsWith('property:')) {
			const propertyName = content.slice('property:'.length).trim();
			showError(container, t('error.propertyNotFound', { name: propertyName }));
		} else {
			showError(container, t('error.couldNotResolve', { content }));
		}
		return;
	}

	// Resolve the file
	const file = plugin.app.metadataCache.getFirstLinkpathDest(fileLink, sourcePath);
	if (!file) {
		showError(container, t('error.fileNotFound', { name: fileLink }));
		return;
	}

	if (file.extension !== 'xmind') {
		showError(container, t('error.notXmindFile', { name: file.name }));
		return;
	}

	// Read the file as ArrayBuffer (cached)
	const fileData = await plugin.readXmindFile(file);

	// The only await in this function sits above every DOM mutation, so a
	// single staleness check here prevents a re-render superseded mid-flight
	// from painting duplicate content into the container.
	if (isStale?.()) return;

	// Per-block `height: N` wins over the global setting.
	const viewerHeight = heightOverride ?? plugin.settings.viewerHeight;

	// Create toolbar if enabled
	const viewerEl = container.createDiv({ cls: 'xmind-viewer-content' });
	// Hover mode: the toolbar occupies its layout space but fades in only
	// while the pointer is over the viewer (see styles.css).
	container.toggleClass('xmind-toolbar-hover', plugin.settings.showToolbar === 'hover');

	// Render
	if (plugin.settings.renderMode === 'online') {
		if (plugin.settings.showToolbar !== 'hidden') {
			createToolbar(plugin, container, file, viewerEl);
		}

		// Online mode: create a fixed-height wrapper so the loading overlay and iframe share the same box.
		const wrapper = viewerEl.createDiv({ cls: 'xmind-viewer-online-wrapper' });
		wrapper.style.height = `${viewerHeight}px`;

		const loadingEl = createLoadingPlaceholder();
		wrapper.appendChild(loadingEl);
		setCleanup(() => renderOnline(wrapper, fileData, { ...plugin.settings, viewerHeight }, loadingEl));
	} else {
		// Thumbnail mode (default): render the XMind-generated preview image.
		// Faster than iframe, fully native XMind fidelity, with a pan/zoom
		// canvas and a fullscreen viewer.
		//
		// The toolbar gets a refresh button that force re-reads the file from
		// disk and re-renders, plus a fullscreen button that opens the same
		// canvas in a near-fullscreen modal.
		const refresh = createThumbnailRefresh(plugin, file, viewerEl, viewerHeight, setCleanup);
		const openFullscreen = async (): Promise<void> => {
			try {
				const entry = await getThumbnailEntry(plugin, file, fileData);
				// The fullscreen shrink is part of the auto-fit feature: with
				// autoFitSparse off, dense and sparse maps alike fill the
				// canvas. The modal computes the contain size from its own
				// measured canvas, so no scale is precomputed here.
				new FullscreenThumbnailModal(plugin.app, entry, file.name, plugin.settings.autoFitSparse).open();
			} catch (e) {
				console.error('xmind-pal: fullscreen open failed', e);
				new Notice(t('error.thumbnailFailed', { message: e instanceof Error ? e.message : String(e) }));
			}
		};
		if (plugin.settings.showToolbar !== 'hidden') {
			createToolbar(plugin, container, file, viewerEl, { refresh, fullscreen: openFullscreen });
		}

		setCleanup(() => renderThumbnail(viewerEl, file, fileData, plugin, { viewerHeight, fileName: file.name }));
	}
}

function getPropertyLink(plugin: XMindViewerPlugin, sourcePath: string, propertyName: string): string | null {
	const file = plugin.app.vault.getAbstractFileByPath(sourcePath);
	if (!file || !(file instanceof TFile)) {
		return null;
	}

	const cache = plugin.app.metadataCache.getFileCache(file);
	if (!cache || !cache.frontmatter) {
		return null;
	}

	const value: unknown = cache.frontmatter[propertyName];
	if (!value || typeof value !== 'string') {
		return null;
	}

	return extractFileLink(value) || value;
}

function extractFileLink(text: string): string | null {
	const trimmed = text.trim();

	// ![[file.xmind]]
	const embedMatch = trimmed.match(/^!\[\[(.+?)\]\]$/);
	if (embedMatch) {
		return embedMatch[1];
	}

	// [[file.xmind]]
	const linkMatch = trimmed.match(/^\[\[(.+?)\]\]$/);
	if (linkMatch) {
		return linkMatch[1];
	}

	return null;
}

/**
 * Create the toolbar above the viewer: file name on the left, action
 * buttons on the right.
 *
 * `actions.fullscreen` (thumbnail mode) opens the pan/zoom canvas in a
 * near-fullscreen modal. `actions.refresh` (thumbnail mode) wires the
 * refresh button; it receives the button element so it can drive the spin
 * animation while the debounced refresh is in flight. Buttons render in
 * the order fullscreen → refresh → open-externally.
 */
function createToolbar(
	plugin: XMindViewerPlugin,
	container: HTMLElement,
	file: TFile,
	viewerEl: HTMLElement,
	actions: {
		fullscreen?: () => void | Promise<void>;
		refresh?: (btn: HTMLElement) => void;
	} = {}
): void {
	const toolbar = container.createDiv({ cls: 'xmind-viewer-toolbar' });
	container.insertBefore(toolbar, viewerEl);

	const filenameEl = toolbar.createDiv({ cls: 'xmind-viewer-filename' });
	filenameEl.textContent = file.name;
	filenameEl.title = file.path;

	// Fullscreen button (thumbnail mode only): opens the same pan/zoom
	// canvas in a near-fullscreen modal for comfortable viewing of large
	// maps — the view counterpart to the open-externally (edit) button.
	if (actions.fullscreen) {
		const fullscreenBtn = toolbar.createDiv({ cls: 'xmind-viewer-open-btn' });
		fullscreenBtn.title = t('ui.fullscreen');
		setIcon(fullscreenBtn, 'maximize-2');
		fullscreenBtn.addEventListener('click', () => void actions.fullscreen?.());
	}

	// Refresh button (thumbnail mode only): force re-reads the file from
	// disk and re-renders. Created before the open button so it sits to
	// its left.
	if (actions.refresh) {
		const btn = toolbar.createDiv({ cls: 'xmind-viewer-open-btn' });
		btn.title = t('ui.refreshThumbnail');
		setIcon(btn, 'refresh-cw');
		btn.addEventListener('click', () => actions.refresh?.(btn));
	}

	const openBtn = toolbar.createDiv({ cls: 'xmind-viewer-open-btn' });
	openBtn.title = t('ui.openWithDefaultApp');
	setIcon(openBtn, 'external-link');
	openBtn.addEventListener('click', () => {
		openWithDefaultApp(plugin, file);
	});

	// Double-click to open is only available in always-shown mode: in hover
	// mode the toolbar floats over the canvas, so a double-click on the
	// covered canvas region must keep the pan/zoom reset semantics instead
	// of silently switching between reveal and reset depending on hover
	// state.
	if (plugin.settings.doubleClickOpen && plugin.settings.showToolbar === 'always') {
		toolbar.addEventListener('dblclick', (e) => {
			// The dblclick-to-open gesture targets the toolbar's empty
			// space (filename area). Double-clicking a toolbar button —
			// e.g. rapidly clicking refresh — must not also launch the
			// external app; buttons own their click semantics.
			if ((e.target as HTMLElement).closest('.xmind-viewer-open-btn')) return;
			openWithDefaultApp(plugin, file);
		});
	}
}

/**
 * Build the click handler for the thumbnail toolbar's refresh button.
 *
 * Flow per click (after the debounce window):
 *   1. Force re-read the .xmind file from disk, bypassing the file cache —
 *      this picks up edits Obsidian's vault events may not have detected.
 *   2. Drop the cached thumbnail so renderThumbnail takes the slow path
 *      with the fresh file data, then re-render.
 *
 * The button spins from the click until the debounced refresh settles —
 * covering the 500ms debounce window — so the user always has feedback.
 * The button element is captured at click time (the toolbar outlives
 * thumbnail re-renders, which only replace the viewer content).
 */
function createThumbnailRefresh(
	plugin: XMindViewerPlugin,
	file: TFile,
	viewerEl: HTMLElement,
	viewerHeight: number,
	setCleanup: (makeCleanup: () => (() => void)) => void
): (btn: HTMLElement) => void {
	let spinningBtn: HTMLElement | null = null;
	// Tracks how many "refresh units" are still pending or executing —
	// used to keep the button spinning across multiple runs.
	//
	// Obsidian's debounce (default resetTimer=false) does NOT reset the
	// timer on each call: clicks within a single 500ms window collapse
	// into one execution, but a click that arrives AFTER a previous timer
	// has fired schedules a fresh 500ms timer. We need to count BOTH
	// cases correctly:
	//   - N clicks collapsing to 1 run → counter should drain to 0 after
	//     that one run, not leave it at N-1 forever.
	//   - Click while a run is still awaiting disk I/O → a second run
	//     is genuinely pending, so the counter must still be > 0 after
	//     the first run's finally.
	//
	// Fix: each click bumps the counter; when the debounced callback
	// actually fires we snap the counter to 1 (this run is consuming
	// all clicks that collapsed into it); finally decrements by 1 and
	// only removes the class when the counter reaches 0 again. A click
	// arriving between "counter snapped to 1" and "finally decrements"
	// bumps it back above 0 — exactly what we want for multi-run gaps.
	let refreshUnits = 0;

	const run = debounce(async () => {
		// This callback is about to execute; collapse any clicks that
		// piled up before the timer fired into this single run.
		refreshUnits = 1;
		try {
			// Guard 1: unloaded while the debounce window is still pending.
			if (!viewerEl.isConnected) return;
			const freshData = await plugin.readXmindFile(file, true);
			// Guard 2: unloaded while the disk read was in flight — don't
			// invalidate the cache or register a cleanup that child.onunload
			// has already cleared, which would otherwise leave renderThumbnail's
			// slow-path drawWhenReady polling forever (and leak the blob URL).
			if (!viewerEl.isConnected) return;
			plugin.invalidateThumbnail(file.path);
			setCleanup(() => renderThumbnail(viewerEl, file, freshData, plugin, {
				viewerHeight,
				fileName: file.name,
			}));
		} catch (e) {
			// Refresh failed (e.g. unreadable zip mid-write) — keep the
			// current view rather than replacing it with an error, but
			// tell the user via a transient Notice. The console error
			// keeps the full stack for debugging; console messages stay
			// untranslated (developer-facing) while the Notice is i18n'd
			// (user-facing).
			console.error('xmind-pal: thumbnail refresh failed', e);
			new Notice(t('error.refreshFailed', { message: e instanceof Error ? e.message : String(e) }));
		} finally {
			refreshUnits = Math.max(0, refreshUnits - 1);
			if (refreshUnits === 0) {
				spinningBtn?.removeClass('xmind-viewer-refreshing');
			}
		}
	}, 500);

	return (btn: HTMLElement) => {
		refreshUnits += 1;
		spinningBtn = btn;
		btn.addClass('xmind-viewer-refreshing');
		run();
	};
}

/** Minimal interface for the undocumented `app.openWithDefaultApp` API. */
interface AppWithDefaultApp {
	openWithDefaultApp?: (path: string) => void;
}

function openWithDefaultApp(plugin: XMindViewerPlugin, file: TFile): void {
	const app = plugin.app as App & AppWithDefaultApp;
	if (typeof app.openWithDefaultApp === 'function') {
		app.openWithDefaultApp(file.path);
	}
}

export function showError(container: HTMLElement, message: string): void {
	const errorEl = container.createDiv({ cls: 'xmind-viewer-error' });
	errorEl.textContent = message;
}

// Block-level height overrides a wider range than the global slider (200–700)
// so a single embed can go notably smaller or larger without touching settings.
const BLOCK_HEIGHT_MIN = 100;
const BLOCK_HEIGHT_MAX = 2000;

/**
 * Parse the value of a block-level `height:` line. Returns null on invalid
 * input (caller falls back to the global setting); valid values are clamped
 * to BLOCK_HEIGHT_MIN–BLOCK_HEIGHT_MAX.
 */
function parseBlockHeight(raw: string): number | null {
	const value = Number(raw);
	if (raw === '' || !Number.isFinite(value) || value <= 0) {
		console.warn(`xmind-pal: invalid block height "${raw}", falling back to the global setting`);
		return null;
	}
	return Math.round(Math.min(BLOCK_HEIGHT_MAX, Math.max(BLOCK_HEIGHT_MIN, value)));
}

function createLoadingPlaceholder(): HTMLElement {
	const el = createDiv();
	el.className = 'xmind-viewer-loading';

	const spinner = createDiv();
	spinner.className = 'xmind-viewer-spinner';
	el.appendChild(spinner);

	const text = createDiv();
	text.className = 'xmind-viewer-loading-text';
	text.textContent = t('ui.loadingMindMap');
	el.appendChild(text);

	return el;
}
