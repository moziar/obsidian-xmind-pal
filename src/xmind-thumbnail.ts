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
const THUMBNAIL_PATH_SET = new Set([...THUMBNAIL_PATHS, 'content.json']);
const CONTENT_JSON_PATH = 'content.json';

/**
 * Auto-fit shrink table (user-tuned anchors, intentionally simple).
 *
 * height h = leaf-row count, width v = nesting depth, both from content.json.
 * Maps exceeding either threshold render exactly as before (no shrink);
 * smaller/sparser maps are shrunk to a fraction of their CSS-fit size.
 *
 * Height anchors: h=3 → 60%, h=5 → 80% (h=6+ → no shrink); linear in
 * between, extrapolated below (h=2 → 50%, h=1 → 40%). Depth anchors:
 * v=3 → 80%, extrapolated below (v=2 → 65%, v=1 → 50%). When both
 * dimensions qualify, the LARGER scale wins (the least shrink of the two).
 *
 * The scale applies to the WIDTH only (see applyFitScale): the note's
 * horizontal space is the same at any viewer height, so a map displays at
 * the same absolute size for 300px and 500px viewers alike — as long as the
 * result fits the height; the class-level max-height: 100% clamps it when
 * it doesn't. Anchors are calibrated against a ~700px note width with a
 * 500px viewer.
 */
const SCALE_MAX_ROWS = 5;
const SCALE_MAX_DEPTH = 3;
const SCALE_ROWS_BASE = 0.6; // scale at height (leaf rows) = 3
const SCALE_ROWS_STEP = 0.1; // per-row slope: 3 → 60%, 5 → 80%
const SCALE_DEPTH_BASE = 0.8; // scale at depth = 3
const SCALE_DEPTH_STEP = 0.15; // per-level slope: 3 → 80%, 2 → 65%, 1 → 50%

function computeFitScale(rows: number, depth: number): number | null {
	if (rows > SCALE_MAX_ROWS || depth > SCALE_MAX_DEPTH) return null;
	const scaleRows = SCALE_ROWS_BASE + (Math.max(rows, 1) - 3) * SCALE_ROWS_STEP;
	const scaleDepth = SCALE_DEPTH_BASE + (Math.max(depth, 1) - 3) * SCALE_DEPTH_STEP;
	return Math.max(scaleRows, scaleDepth);
}

/** Minimal shape of the topics we walk inside content.json. */
interface XMindTopicLike {
	structureClass?: string;
	children?: {
		attached?: XMindTopicLike[];
		detached?: XMindTopicLike[];
	};
}

interface ContentMetrics {
	/** Height (h): leaf-row count — leaves stack vertically in compact layouts. */
	leafRows: number;
	/** Width (v): nesting depth, longest root-to-leaf path, root included. */
	depth: number;
}

function walkMetrics(topic: XMindTopicLike, depth: number, acc: ContentMetrics): void {
	const kids = [...(topic.children?.attached ?? []), ...(topic.children?.detached ?? [])];
	if (depth > acc.depth) acc.depth = depth;
	if (kids.length === 0) acc.leafRows++;
	else for (const kid of kids) walkMetrics(kid, depth + 1, acc);
}

/**
 * Compute h (leaf rows) and v (depth) of the first sheet from
 * content.json.
 *
 * A balanced map spreads branches on both sides of the root; its rendered
 * height follows the taller side, i.e. about half the leaf count. Note the
 * suffix test must be exact — "unbalanced" contains "balanced". Returns null
 * for legacy files without content.json or on any parse failure (no shrink).
 */
function parseContentMetrics(json: Uint8Array | undefined): ContentMetrics | null {
	if (!json) return null;
	try {
		const doc: unknown = JSON.parse(new TextDecoder().decode(json));
		const sheets = Array.isArray(doc) ? doc : [];
		const root = (sheets[0] as { rootTopic?: XMindTopicLike } | undefined)?.rootTopic;
		if (!root) return null;
		const acc: ContentMetrics = { depth: 0, leafRows: 0 };
		walkMetrics(root, 1, acc);
		if (acc.leafRows <= 0) return null;
		const leafRows = root.structureClass?.endsWith('map.balanced')
			? Math.ceil(acc.leafRows / 2)
			: acc.leafRows;
		return { depth: acc.depth, leafRows };
	} catch {
		return null;
	}
}

/**
 * Auto-fit: cap the thumbnail at a fraction of its CSS-fit size by lowering
 * the <img>'s max-width only. The note's horizontal space is constant across
 * viewer heights, so a width-driven scale renders the same absolute image
 * size at 300px and 500px viewers alike; the class-level max-height: 100%
 * stays in force as a safety clamp for the rare case the result doesn't fit
 * the height. The container keeps its full height and flex-centers the
 * smaller image, so the surrounding letterbox shows white. Pan/zoom measures
 * the laid-out image lazily, so the shrunk fit becomes the reset/initial
 * state for free.
 */
function applyFitScale(img: HTMLImageElement, fitScale: number): void {
	img.style.maxWidth = `${Math.round(fitScale * 100)}%`;
}

/**
 * Extract the thumbnail image (plus content.json for the auto-fit metrics)
 * from an .xmind (ZIP) archive.
 *
 * Uses fflate's `filter` option so only the thumbnail entry and content.json
 * are decompressed; other entries (attachments/, etc.) are skipped at the
 * local-file-header stage without spending CPU on inflate. This keeps both
 * memory peak and CPU time low even for .xmind files that embed large
 * attachments.
 *
 * The async `unzip` variant is used (not `unzipSync`) so decompression runs
 * in a Web Worker and never blocks the main thread.
 */
function extractThumbnail(
	fileData: ArrayBuffer
): Promise<{ bytes: Uint8Array; metrics: ContentMetrics | null }> {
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
			if (bytes) {
				return { bytes, metrics: parseContentMetrics(files[CONTENT_JSON_PATH]) };
			}
		}
		throw new Error('thumbnail not found in xmind file');
	});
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
	const { bytes } = await extractThumbnail(fileData);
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
 * Auto-fit (when `autoFitSparse` is on): sparse maps are shrunk to a
 * fraction of the fit size per the `computeFitScale` table, derived purely
 * from content.json (height h = leaf rows, width v = depth) and the viewer
 * height. The scale is known at extraction time, so even the first render
 * applies it synchronously — no measurement, no flash. Fullscreen view is
 * unaffected.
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

	const mount = (dataUri: string, naturalWidth: number, naturalHeight: number, fitScale: number | null): void => {
		if (cancelled) return;
		container.empty();
		const img = createThumbnailImg(dataUri, options.fileName, naturalWidth, naturalHeight);
		if (autoFit && fitScale !== null) applyFitScale(img, fitScale);
		container.appendChild(img);
		detachPanZoom = attachPanZoom(container, img);
		// Cache the data URI once the browser knows the image's natural
		// dimensions, so re-renders (e.g. Obsidian's reading-mode virtual
		// scroller) take the fast path. Registration is unconditional: even
		// if this view is unmounted first, lookupThumbnail still validates
		// the entry against the file's mtime before reusing it.
		img.addEventListener('load', () => {
			plugin.registerThumbnail(file, dataUri, img.naturalWidth, img.naturalHeight, options.viewerHeight, fitScale);
		}, { once: true });
	};

	// Fast path: reuse a previously rendered data URI. Skips the unzip
	// pipeline entirely. This is the critical path for Obsidian's Reading
	// Mode virtual scroller, which repeatedly unloads and reloads the same
	// section as the user scrolls.
	const cached = plugin.lookupThumbnail(file);
	// Only reuse the cached image when the viewer height matches: reusing an
	// entry drawn for another height would render at a stale size until the
	// slow path re-registers the entry for the current height.
	if (cached && cached.viewerHeight === options.viewerHeight) {
		mount(cached.url, cached.width, cached.height, cached.fitScale);
		return () => {
			cancelled = true;
			detachPanZoom?.();
			el.empty();
		};
	}

	// Slow path: unzip + base64-encode the raw thumbnail bytes.
	extractThumbnail(fileData).then(({ bytes, metrics }) => {
		if (cancelled) return;
		const fitScale = metrics
			? computeFitScale(metrics.leafRows, metrics.depth)
			: null;
		const mime = bytes[0] === 0x89 ? 'image/png' : 'image/jpeg';
		mount(bytesToDataUri(bytes, mime), 0, 0, fitScale);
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
