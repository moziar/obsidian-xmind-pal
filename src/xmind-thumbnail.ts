import { TFile } from 'obsidian';
import { unzip, Unzipped } from 'fflate';
import XMindViewerPlugin from './main';
import { attachPanZoom } from './pan-zoom';
import { t } from './i18n';

const THUMBNAIL_PATHS = [
	'Thumbnails/thumbnail.png',
	'Thumbnails/thumbnail.jpg',
	'thumbnails/thumbnail.png',
	'thumbnails/thumbnail.jpg',
];
const THUMBNAIL_PATH_SET = new Set(THUMBNAIL_PATHS);

/**
 * Extract the thumbnail image from an .xmind (ZIP) archive.
 *
 * Uses fflate's `filter` option so only the thumbnail entry is decompressed;
 * other entries (content.json, attachments/, etc.) are skipped at the
 * local-file-header stage without spending CPU on inflate. This keeps both
 * memory peak and CPU time low even for .xmind files that embed large
 * attachments.
 *
 * The async `unzip` variant is used (not `unzipSync`) so decompression runs
 * in a Web Worker and never blocks the main thread.
 */
function extractThumbnail(fileData: ArrayBuffer): Promise<Uint8Array> {
	const compressed = new Uint8Array(fileData);
	return new Promise<Unzipped>((resolve, reject) => {
		unzip(compressed, { filter: (file) => THUMBNAIL_PATH_SET.has(file.name) }, (err, files) => {
			if (err || !files) {
				reject(err ?? new Error('unzip failed'));
				return;
			}
			resolve(files);
		});
	}).then(files => {
		for (const p of THUMBNAIL_PATHS) {
			const bytes = files[p];
			if (bytes) return bytes;
		}
		throw new Error('thumbnail not found in xmind file');
	});
}

export interface ThumbnailRenderOptions {
	viewerHeight: string;
	/**
	 * File name to display in Obsidian's image Lightbox (v1.13.4+).
	 * The `.xmind` extension is stripped automatically.
	 */
	fileName: string;
}

/**
 * Encode raw image bytes as a base64 data URI.
 *
 * The data URI serves double duty: it is the displayed <img> src AND the
 * cached URL that Obsidian's image Lightbox re-loads when the user clicks.
 * Data URIs are self-contained and never expire (unlike blob URLs, which
 * can be revoked before the Lightbox opens), so no lifecycle management is
 * needed beyond the plugin's LRU cache.
 */
function bytesToDataUri(bytes: Uint8Array, mime: string): string {
	let binary = '';
	const CHUNK = 0x8000;
	for (let i = 0; i < bytes.length; i += CHUNK) {
		binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
	}
	return `data:${mime};base64,${btoa(binary)}`;
}

/**
 * Create the thumbnail <img>. The data URI keeps the original image
 * untouched (no canvas re-encode), so pan/zoom displays the sharpest
 * available pixels.
 *
 * `naturalWidth`/`naturalHeight` attributes reserve the layout box with the
 * correct aspect ratio before the data URI finishes decoding. Pass 0 when
 * the dimensions are unknown (e.g. uncached extraction) — the CSS fit
 * (`max-width`/`max-height` 100%) still sizes it correctly once decoded.
 */
export function createThumbnailImg(
	dataUri: string,
	fileName: string,
	naturalWidth: number,
	naturalHeight: number
): HTMLImageElement {
	const img = createEl('img');
	// Use the xmind file name (without extension) as alt text so
	// Obsidian's image Lightbox (v1.13.4+) displays it as the title.
	img.alt = fileName.replace(/\.xmind$/i, '');
	img.className = 'xmind-viewer-thumbnail-img';
	if (naturalWidth > 0 && naturalHeight > 0) {
		img.width = naturalWidth;
		img.height = naturalHeight;
	}
	img.src = dataUri;
	return img;
}

export interface ThumbnailEntry {
	url: string;
	width: number;
	height: number;
}

/**
 * Resolve the thumbnail data URI for `file`, preferring the plugin cache.
 *
 * Used by the fullscreen modal, which opens on demand (possibly before the
 * inline canvas has rendered, or after the cache was evicted). On a cache
 * miss the raw bytes are extracted and encoded directly; natural dimensions
 * are left 0 and the browser's decoder fills them in on load.
 */
export async function getThumbnailEntry(
	plugin: XMindViewerPlugin,
	file: TFile,
	fileData: ArrayBuffer
): Promise<ThumbnailEntry> {
	const cached = plugin.lookupThumbnail(file);
	if (cached) return cached;
	const bytes = await extractThumbnail(fileData);
	const mime = bytes[0] === 0x89 ? 'image/png' : 'image/jpeg';
	return { url: bytesToDataUri(bytes, mime), width: 0, height: 0 };
}

/**
 * Render an XMind thumbnail image into `el` as a pan/zoom canvas.
 *
 * The thumbnail fills the container (height = `options.viewerHeight`) via
 * CSS fit (`max-width`/`max-height` 100%); `attachPanZoom` adds drag-to-pan,
 * Ctrl/Cmd+wheel zoom and a reset control on top of it, while a plain click
 * still opens Obsidian's built-in image Lightbox.
 *
 * No dimension measurement is needed at render time — the CSS fit and the
 * lazy measurements inside pan-zoom both work on detached elements, so the
 * previous requestAnimationFrame wait loop is unnecessary.
 */
export function renderThumbnail(
	el: HTMLElement,
	file: TFile,
	fileData: ArrayBuffer,
	plugin: XMindViewerPlugin,
	options: ThumbnailRenderOptions
): () => void {
	const container = createDiv();
	container.className = 'xmind-viewer-thumbnail';
	container.style.height = options.viewerHeight;
	el.appendChild(container);

	let cancelled = false;
	let detachPanZoom: (() => void) | null = null;

	const mount = (dataUri: string, naturalWidth: number, naturalHeight: number): void => {
		if (cancelled) return;
		container.empty();
		const img = createThumbnailImg(dataUri, options.fileName, naturalWidth, naturalHeight);
		container.appendChild(img);
		detachPanZoom = attachPanZoom(container, img);
		// Cache the data URI once the browser knows the image's natural
		// dimensions, so re-renders (e.g. Obsidian's reading-mode virtual
		// scroller) take the fast path. Registration is unconditional: even
		// if this view is unmounted first, lookupThumbnail still validates
		// the entry against the file's mtime before reusing it.
		img.addEventListener('load', () => {
			plugin.registerThumbnail(file, dataUri, img.naturalWidth, img.naturalHeight);
		}, { once: true });
	};

	// Fast path: reuse a previously rendered data URI. Skips the unzip
	// pipeline entirely. This is the critical path for Obsidian's Reading
	// Mode virtual scroller, which repeatedly unloads and reloads the same
	// section as the user scrolls.
	const cached = plugin.lookupThumbnail(file);
	if (cached) {
		mount(cached.url, cached.width, cached.height);
		return () => {
			cancelled = true;
			detachPanZoom?.();
			el.empty();
		};
	}

	// Slow path: unzip + base64-encode the raw thumbnail bytes.
	extractThumbnail(fileData).then(bytes => {
		if (cancelled) return;
		const mime = bytes[0] === 0x89 ? 'image/png' : 'image/jpeg';
		mount(bytesToDataUri(bytes, mime), 0, 0);
	}).catch(e => {
		if (cancelled) return;
		container.empty();
		const errorEl = createDiv();
		errorEl.className = 'xmind-viewer-error';
		errorEl.textContent = t('error.thumbnailFailed', { message: e instanceof Error ? e.message : String(e) });
		el.appendChild(errorEl);
	});

	return () => {
		cancelled = true;
		detachPanZoom?.();
		el.empty();
	};
}
