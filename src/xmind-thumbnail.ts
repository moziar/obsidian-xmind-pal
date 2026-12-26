import { TFile } from 'obsidian';
import { unzip, Unzipped } from 'fflate';
import XMindViewerPlugin from './main';
import { attachPanZoom } from './pan-zoom';
import { t } from './i18n';
import {
	ESTIMATED_CANVAS,
	ESTIMATED_NOTE_WIDTH,
	MapMetrics,
	NOTE_WIDTH_REFINE_THRESHOLD_PX,
	computeInlineShrink,
	measureContentBBox,
	parseContentMetrics,
} from './xmind-scale';

const THUMBNAIL_PATHS = [
	'Thumbnails/thumbnail.png',
	'Thumbnails/thumbnail.jpg',
	'thumbnails/thumbnail.png',
	'thumbnails/thumbnail.jpg',
];
const THUMBNAIL_PATH_SET = new Set([...THUMBNAIL_PATHS, 'content.json']);
const CONTENT_JSON_PATH = 'content.json';

/**
 * Extract the thumbnail image (plus the scaling metrics derived from
 * content.json and the pixel-measured content bbox) from an .xmind (ZIP)
 * archive.
 *
 * Uses fflate's `filter` option so only the thumbnail entry and content.json
 * are decompressed; other entries (attachments/, etc.) are skipped at the
 * local-file-header stage without spending CPU on inflate. This keeps both
 * memory peak and CPU time low even for .xmind files that embed large
 * attachments.
 *
 * The async `unzip` variant is used (not `unzipSync`) so decompression runs
 * in a Web Worker and never blocks the main thread. The PNG bbox measurement
 * likewise inflates in the worker; only the unfilter/scan runs on the main
 * thread (once per file — results are cached with the thumbnail).
 */
async function extractThumbnail(
	fileData: ArrayBuffer
): Promise<{ dataUri: string; metrics: MapMetrics }> {
	const compressed = new Uint8Array(fileData);
	const files = await new Promise<Unzipped>((resolve, reject) => {
		unzip(compressed, { filter: (file) => THUMBNAIL_PATH_SET.has(file.name) }, (err, unzipped) => {
			if (err || !unzipped) {
				reject(err ?? new Error('unzip failed'));
				return;
			}
			resolve(unzipped);
		});
	});
	for (const p of THUMBNAIL_PATHS) {
		const bytes = files[p];
		if (bytes) {
			const parsed = parseContentMetrics(files[CONTENT_JSON_PATH]);
			// The pixel bbox is only available for PNG thumbnails; JPEG would
			// need a full image decoder, so those fall back to the legacy
			// count-based table via metrics.rows/depth.
			const bbox = bytes[0] === 0x89 ? await measureContentBBox(bytes) : null;
			const metrics: MapMetrics = {
				bboxH: bbox ? bbox.h : null,
				rootGlyphH: bbox ? bbox.rootGlyphH : null,
				rows: parsed ? parsed.leafRows : null,
				depth: parsed ? parsed.depth : null,
			};
			const mime = bytes[0] === 0x89 ? 'image/png' : 'image/jpeg';
			return { dataUri: bytesToDataUri(bytes, mime), metrics };
		}
	}
	throw new Error('thumbnail not found in xmind file');
}

export interface ThumbnailRenderOptions {
	viewerHeight: number;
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
	/** Per-map scaling inputs (pixel bbox + content.json counts). */
	metrics: MapMetrics;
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
	if (cached) {
		return {
			url: cached.url,
			width: cached.width,
			height: cached.height,
			metrics: {
				bboxH: cached.bboxH,
				rootGlyphH: cached.rootGlyphH,
				rows: cached.rows,
				depth: cached.depth,
			},
		};
	}
	const { dataUri, metrics } = await extractThumbnail(fileData);
	return { url: dataUri, width: 0, height: 0, metrics };
}

/**
 * Render an XMind thumbnail image into `el` as a pan/zoom canvas.
 *
 * The thumbnail fills the container (height = `options.viewerHeight`) via
 * CSS fit (`max-width`/`max-height` 100%); `attachPanZoom` adds drag-to-pan,
 * Ctrl/Cmd+wheel zoom and a reset control on top of it, while a plain click
 * still opens Obsidian's built-in image Lightbox.
 *
 * Auto-fit (when `autoFitSparse` is on): sparse maps are shrunk so the root
 * node's glyph height matches the note's h2 — an absolute target, so the
 * same file renders at the same text size in any embed height. The shrink
 * applies as `max-width: s%` + `max-height: s×viewerHeight px`: the browser
 * resolves both constraints against the image aspect and lands exactly on
 * fit×s, whether the width or the height is the binding dimension. The
 * fraction is computed from the pixel-measured content bbox and content.json
 * (see xmind-scale.ts), so it is known at extraction time — even the first
 * render applies it synchronously, no flash. The note width is not
 * measurable while the container is detached, so it starts from an estimate
 * and a ResizeObserver refines the fraction once attached; the percentage
 * max-width keeps the size self-correcting across pane resizes in between.
 *
 * Fullscreen view is unaffected — it computes its own contain-based size.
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
	container.style.height = `${options.viewerHeight}px`;
	el.appendChild(container);

	let cancelled = false;
	let detachPanZoom: (() => void) | null = null;
	const autoFit = plugin.settings.autoFitSparse;

	// Current best-known inputs for the shrink computation.
	let img: HTMLImageElement | null = null;
	let metrics: MapMetrics | null = null;
	let noteWidth = ESTIMATED_NOTE_WIDTH;

	const applyShrink = (natW: number, natH: number): void => {
		if (!img || !metrics) return;
		const shrink = computeInlineShrink(metrics, natW, natH, options.viewerHeight, noteWidth);
		if (shrink === null) {
			img.style.removeProperty('max-width');
			img.style.removeProperty('max-height');
			return;
		}
		img.style.maxWidth = `${(shrink * 100).toFixed(1)}%`;
		img.style.maxHeight = `${Math.round(shrink * options.viewerHeight)}px`;
	};

	// Refine the shrink fraction once the container is attached to the DOM
	// (and on later pane resizes past the threshold). Between corrections the
	// percentage max-width keeps the applied size correct relative to the
	// actual container; the observer only fixes the fraction itself.
	let resizeObserver: ResizeObserver | null = null;
	if (autoFit) {
		resizeObserver = new ResizeObserver((entries) => {
			const width = entries[0]?.contentRect.width ?? 0;
			if (!width || Math.abs(width - noteWidth) < NOTE_WIDTH_REFINE_THRESHOLD_PX) return;
			noteWidth = width;
			if (img) {
				applyShrink(img.naturalWidth || ESTIMATED_CANVAS.width, img.naturalHeight || ESTIMATED_CANVAS.height);
			}
		});
		resizeObserver.observe(container);
	}

	const mount = (dataUri: string, naturalWidth: number, naturalHeight: number, mapMetrics: MapMetrics): void => {
		if (cancelled) return;
		container.empty();
		const image = createThumbnailImg(dataUri, options.fileName, naturalWidth, naturalHeight);
		img = image;
		metrics = mapMetrics;
		if (autoFit) {
			applyShrink(
				naturalWidth || ESTIMATED_CANVAS.width,
				naturalHeight || ESTIMATED_CANVAS.height
			);
		}
		container.appendChild(image);
		detachPanZoom = attachPanZoom(container, image);
		// Cache the data URI once the browser knows the image's natural
		// dimensions, so re-renders (e.g. Obsidian's reading-mode virtual
		// scroller) take the fast path. Registration is unconditional: even
		// if this view is unmounted first, lookupThumbnail still validates
		// the entry against the file's mtime before reusing it.
		image.addEventListener('load', () => {
			// The slow path mounts before the image decodes and sizes from
			// the estimated canvas; refine if the real dimensions differ.
			if (autoFit && (image.naturalWidth !== naturalWidth || image.naturalHeight !== naturalHeight)) {
				applyShrink(image.naturalWidth, image.naturalHeight);
			}
			plugin.registerThumbnail(file, dataUri, image.naturalWidth, image.naturalHeight, mapMetrics);
		}, { once: true });
	};

	// Fast path: reuse a previously rendered data URI. Skips the unzip
	// pipeline entirely. This is the critical path for Obsidian's Reading
	// Mode virtual scroller, which repeatedly unloads and reloads the same
	// section as the user scrolls. The shrink fraction is recomputed from the
	// cached metrics against the current viewer height, so no height
	// validation is needed here.
	const cached = plugin.lookupThumbnail(file);
	if (cached) {
		mount(cached.url, cached.width, cached.height, {
			bboxH: cached.bboxH,
			rootGlyphH: cached.rootGlyphH,
			rows: cached.rows,
			depth: cached.depth,
		});
		return () => {
			cancelled = true;
			detachPanZoom?.();
			resizeObserver?.disconnect();
			el.empty();
		};
	}

	// Slow path: unzip + base64-encode the raw thumbnail bytes (+ bbox scan).
	extractThumbnail(fileData).then(({ dataUri, metrics: mapMetrics }) => {
		if (cancelled) return;
		mount(dataUri, 0, 0, mapMetrics);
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
		resizeObserver?.disconnect();
		el.empty();
	};
}
