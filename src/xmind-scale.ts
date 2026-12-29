/**
 * Scaling model for XMind thumbnails.
 *
 * XMind renders every thumbnail onto a fixed-size canvas (~2100×1300) and
 * scales the map content to fill it — width-bound for wide sparse maps,
 * height-bound for tall dense ones. A node's pixel size inside the image
 * therefore varies per file and cannot be derived from node counts alone.
 * The model measures the actual content bounding box from the PNG pixels
 * (see `measureContentBBox`) and normalizes it by the leaf-row count:
 *
 *   row = bboxH / h          — image pixels per visual row
 *   g   = d × row × φ        — on-screen root glyph height at CSS fit,
 *                              where d = min(Wc/imgW, Hc/imgH) is the
 *                              container's fit scale
 *   s   = min(1, G / g)      — shrink factor (never upscales)
 *
 * Inline, G is the note's h2 glyph height (root text aligns with body
 * headings, an absolute target independent of the embed height). Fullscreen,
 * G is proportional to the image height — the measured root glyph height
 * when the pixel scan found the root text, else the row-based estimate —
 * which cancels the fit scale: the fullscreen shrink depends only on the
 * map's own internal scale, so it is window-independent while the absolute
 * size still follows the window.
 */

/** Root glyph height as a fraction of the visual row height (image px). Measured 0.36–0.47 across default-theme test maps; median 0.41. */
const ROOT_GLYPH_ROW_RATIO = 0.41;

/**
 * Fullscreen target row height (image px) at the reference canvas height.
 * φ × content height (~1193px) / 12 rows ≈ 41px → the fill transition lands
 * at roughly 12 leaf rows: fewer rows shrink so the root glyph stays around
 * heading-1 size, more rows fill the canvas completely.
 */
const FULLSCREEN_ROW_TARGET_PX = 41;

/**
 * Fullscreen target root-glyph height (image px) at the reference canvas
 * height, used when the pixel scan measured the root text. 36px ≈ the glyph
 * height of a heading-1 root (0.8 × 32px font ÷ 0.717 contain scale) on the
 * reference canvas: the criterion normalizes every map's root text to ≈h1
 * regardless of theme font sizes, line wraps and row pitch. Falls back to
 * the row-based estimate when the root text isn't measurable.
 */
const FULLSCREEN_ROOT_GLYPH_TARGET_PX = 36;

/** Thumbnail canvas height the fullscreen targets were calibrated against; the targets scale with the real image height for robustness. */
const REFERENCE_CANVAS_HEIGHT = 1300;

/** Glyph height ≈ 0.8 × CSS font size (mixed CJK/Latin); cancels out when comparing same-font text. */
const GLYPH_TO_FONT_RATIO = 0.8;

/** Fallback h2 font size (Obsidian default: 1.6em × 16px). */
const FALLBACK_H2_FONT_PX = 25.6;

/** Note-width estimate used until the container is measurable (detached render); corrected by the ResizeObserver. */
export const ESTIMATED_NOTE_WIDTH = 700;

/** Note-width change (px) above which the inline shrink fraction is recomputed. */
export const NOTE_WIDTH_REFINE_THRESHOLD_PX = 24;

/** Thumbnail canvas estimate used until the image decodes (XMind's fixed export size). */
export const ESTIMATED_CANVAS = { width: 2100, height: 1300 } as const;

/** Per-map scaling inputs derived from the thumbnail file. */
export interface MapMetrics {
	/** Measured content bounding-box height inside the thumbnail (px); null when unavailable (JPEG / decode failure). */
	bboxH: number | null;
	/**
	 * Measured root text glyph height (px): inside the tallest solid root
	 * box, the tallest band of white-text rows. Null when not measurable
	 * (JPEG thumbnails, borderless roots, decode failure) — the fullscreen
	 * criterion then falls back to the row-based estimate.
	 */
	rootGlyphH: number | null;
	/** Leaf-row count from content.json (balanced maps: taller side); null when missing. */
	rows: number | null;
	/** Nesting depth from content.json — used only by the legacy fallback. */
	depth: number | null;
}

/** Measured content bounding box inside the thumbnail image, in image pixels. */
export interface ContentBBox {
	w: number;
	h: number;
	rootGlyphH: number | null;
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
export function parseContentMetrics(json: Uint8Array | undefined): ContentMetrics | null {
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

// ---------------------------------------------------------------------------
// Pixel measurement
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

interface PngLayout {
	width: number;
	height: number;
	channels: number;
	idat: Uint8Array[];
	plte: Uint8Array | null;
}

/**
 * Walk the PNG chunk structure and collect everything the bbox scan needs.
 * Returns null for anything the scan can't handle (non-8-bit depth, Adam7
 * interlacing, unknown color types) — callers fall back to the legacy table.
 */
function parsePngLayout(png: Uint8Array): PngLayout | null {
	if (png.length < 8) return null;
	for (let i = 0; i < 8; i++) {
		if (png[i] !== PNG_SIGNATURE[i]) return null;
	}
	const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
	let off = 8;
	let width = 0;
	let height = 0;
	let colorType = -1;
	let bitDepth = 0;
	let interlace = 0;
	const idat: Uint8Array[] = [];
	let plte: Uint8Array | null = null;
	while (off + 8 <= png.length) {
		const len = view.getUint32(off);
		const dataStart = off + 8;
		if (off + 12 + len > png.length) break;
		const type = String.fromCharCode(png[off + 4], png[off + 5], png[off + 6], png[off + 7]);
		if (type === 'IHDR') {
			width = view.getUint32(dataStart);
			height = view.getUint32(dataStart + 4);
			bitDepth = png[dataStart + 8];
			colorType = png[dataStart + 9];
			interlace = png[dataStart + 12];
		} else if (type === 'PLTE') {
			plte = png.subarray(dataStart, dataStart + len);
		} else if (type === 'IDAT') {
			idat.push(png.subarray(dataStart, dataStart + len));
		} else if (type === 'IEND') {
			break;
		}
		off = dataStart + len + 4; // skip CRC
	}
	const channelsByType: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
	const channels = channelsByType[colorType];
	if (!width || !height || !channels || bitDepth !== 8 || interlace !== 0 || idat.length === 0) {
		return null;
	}
	return { width, height, channels, idat, plte };
}

function isContentPixel(px: Uint8Array, i: number, channels: number, plte: Uint8Array | null): boolean {
	switch (channels) {
		case 1: {
			// Grayscale, or palette (1 byte index → PLTE lookup)
			const v = px[i];
			if (plte) {
				return !(plte[v * 3] > 245 && plte[v * 3 + 1] > 245 && plte[v * 3 + 2] > 245);
			}
			return v < 240;
		}
		case 2:
			// Gray + alpha
			return px[i + 1] > 10 && px[i] < 240;
		case 3:
			// RGB: background is uniform near-white
			return !(px[i] > 245 && px[i + 1] > 245 && px[i + 2] > 245);
		default:
			// RGBA: fully transparent pixels are background
			if (px[i + 3] <= 10) return false;
			return !(px[i] > 245 && px[i + 1] > 245 && px[i + 2] > 245);
	}
}

// Root-text detection constants (image px; X runs are measured on the same
// stride-2 samples as the bbox scan, so horizontal values are in px).
/** Vertical run a column needs before its pixel counts as "box interior" — excludes thin connector lines. */
const ROOT_BOX_V_SOLID = 24;
/** Horizontal gap (px) that may be bridged inside a box row — large-text rows carry sparse glyph gaps (ascender/descender regions) up to ~100px. */
const ROOT_BOX_H_BRIDGE = 120;
/** A row joins a band when its bridged solid run exceeds this fraction of the canvas width. */
const ROOT_BOX_RUN_FRAC = 0.1;
/** Minimum rows for a band to count (a connector line is ~10px). */
const ROOT_BOX_MIN_ROWS = 8;
/** Probe row position (fraction of band height from its top) — away from connector attachments at the vertical middle. */
const ROOT_BOX_PROBE_FRAC = 0.2;
/** Minimum probe offset (rows) from the band top. */
const ROOT_BOX_PROBE_MIN = 8;
/** Horizontal inset (px) from the box edges — skips rounded-corner background artifacts; capped for narrow boxes. */
const ROOT_BOX_INSET_MAX = 40;
const ROOT_BOX_INSET_FRAC = 0.08;
/** White samples per row that mark a text row inside the box interior. */
const ROOT_TEXT_WHITE_MIN = 2;
/** Minimum rows for an inner text-line group to count as the root glyph. */
const ROOT_LINE_MIN_ROWS = 6;

/**
 * Strong ink = dark or saturated pixels: solid node fills (black, red,
 * blue...) but not the light pastel fills of boundary/summary containers.
 */
function isStrongInk(px: Uint8Array, i: number, channels: number, plte: Uint8Array | null): boolean {
	let r: number, g: number, b: number;
	switch (channels) {
		case 1: {
			const v = px[i];
			if (plte) {
				r = plte[v * 3];
				g = plte[v * 3 + 1];
				b = plte[v * 3 + 2];
			} else {
				return v < 200;
			}
			break;
		}
		case 2:
			// Gray + alpha
			return px[i + 1] > 10 && px[i] < 200;
		case 3:
			r = px[i];
			g = px[i + 1];
			b = px[i + 2];
			break;
		default:
			if (px[i + 3] <= 10) return false;
			r = px[i];
			g = px[i + 1];
			b = px[i + 2];
			break;
	}
	const lum = 0.299 * r + 0.587 * g + 0.114 * b;
	if (lum < 200) return true;
	const mx = Math.max(r, g, b);
	const mn = Math.min(r, g, b);
	return mx - mn > 60 && mx > 60;
}

/** Reconstruct one filtered scanline into `cur` and return false on unknown filters. */
function unfilterRow(raw: Uint8Array, src: number, filter: number, stride: number, bpp: number, prev: Uint8Array, cur: Uint8Array): boolean {
	switch (filter) {
		case 0: // None
			cur.set(raw.subarray(src, src + stride));
			return true;
		case 1: // Sub
			for (let i = 0; i < stride; i++) {
				cur[i] = (raw[src + i] + (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
			}
			return true;
		case 2: // Up
			for (let i = 0; i < stride; i++) {
				cur[i] = (raw[src + i] + prev[i]) & 0xff;
			}
			return true;
		case 3: // Average
			for (let i = 0; i < stride; i++) {
				const left = i >= bpp ? cur[i - bpp] : 0;
				cur[i] = (raw[src + i] + ((left + prev[i]) >> 1)) & 0xff;
			}
			return true;
		case 4: { // Paeth
			for (let i = 0; i < stride; i++) {
				const left = i >= bpp ? cur[i - bpp] : 0;
				const up = prev[i];
				const upLeft = i >= bpp ? prev[i - bpp] : 0;
				const p = left + up - upLeft;
				const pa = Math.abs(p - left);
				const pb = Math.abs(p - up);
				const pc = Math.abs(p - upLeft);
				const pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
				cur[i] = (raw[src + i] + pred) & 0xff;
			}
			return true;
		}
		default:
			return false;
	}
}

function scanBBox(layout: PngLayout, raw: Uint8Array): ContentBBox | null {
	const { width, height, channels, plte } = layout;
	const stride = width * channels;
	if (raw.length < height * (stride + 1)) return null;
	let minY = -1;
	let maxY = -1;
	let minX = width;
	let maxX = -1;
	const prev = new Uint8Array(stride);
	const cur = new Uint8Array(stride);
	// Pass 1: content bbox + root box band. A root box is the tallest run of
	// consecutive rows holding a wide bridged strong-ink span; the per-column
	// vertical run (2D solidity) excludes thin connector lines, and the span
	// fraction excludes text-only rows. Per-row span ranges are kept so a
	// probe row can supply the box's own x-range in pass 2.
	const cols = Math.ceil(width / 2);
	const vRun = new Int32Array(cols);
	const rowBx0 = new Int32Array(height).fill(-1);
	const rowBx1 = new Int32Array(height).fill(-1);
	let bandStart = -1;
	let bandLen = 0;
	let bandCur = -1;
	for (let y = 0; y < height; y++) {
		const rowStart = y * (stride + 1);
		if (!unfilterRow(raw, rowStart + 1, raw[rowStart], stride, channels, prev, cur)) return null;
		// X is subsampled by 2 — a ±1px bbox error is irrelevant at 2100px
		// width, and it halves the scan cost. Rows are scanned exactly (the
		// vertical extent feeds the row-height estimate).
		let rowHas = false;
		let run = 0;
		let gap = 0;
		let longest = 0;
		let runX0 = 0;
		let bx0 = 0;
		let bx1 = 0;
		for (let sx = 0; sx < cols; sx++) {
			const x = sx * 2;
			const i = x * channels;
			if (isContentPixel(cur, i, channels, plte)) {
				rowHas = true;
				if (x < minX) minX = x;
				if (x > maxX) maxX = x;
			}
			if (isStrongInk(cur, i, channels, plte)) {
				vRun[sx]++;
			} else {
				vRun[sx] = 0;
			}
			if (vRun[sx] >= ROOT_BOX_V_SOLID) {
				if (run === 0) runX0 = x;
				run += (run > 0 ? gap : 0) + 2;
				gap = 0;
				if (run > longest) {
					longest = run;
					bx0 = runX0;
					bx1 = x;
				}
			} else if (run > 0) {
				gap += 2;
				if (gap > ROOT_BOX_H_BRIDGE) {
					run = 0;
					gap = 0;
				}
			}
		}
		if (rowHas) {
			if (minY < 0) minY = y;
			maxY = y;
		}
		prev.set(cur);
		if (longest > width * ROOT_BOX_RUN_FRAC) {
			rowBx0[y] = bx0;
			rowBx1[y] = bx1;
			if (bandCur < 0) bandCur = y;
		} else if (bandCur >= 0) {
			const len = y - bandCur;
			if (len > bandLen) {
				bandLen = len;
				bandStart = bandCur;
			}
			bandCur = -1;
		}
	}
	// Flush a band that runs to the last row.
	if (bandCur >= 0 && height - bandCur > bandLen) {
		bandLen = height - bandCur;
		bandStart = bandCur;
	}
	// Pass 2: text lines inside the box interior. The box x-range comes from
	// a probe row near the band top (connectors attach at the vertical
	// middle, so the probe row spans the box itself); the inset skips
	// rounded-corner background artifacts. A text row holds non-strong
	// (white) pixels inside the dark fill — the full glyph band including
	// sparse ascender/descender rows. The tallest contiguous text group is
	// the root glyph height (one line for wrapped roots).
	let rootGlyphH: number | null = null;
	if (bandStart >= 0 && bandLen >= ROOT_BOX_MIN_ROWS) {
		const probeOffset = Math.min(Math.max(ROOT_BOX_PROBE_MIN, Math.floor(bandLen * ROOT_BOX_PROBE_FRAC)), bandLen - 1);
		const probe = bandStart + probeOffset;
		const pbx0 = rowBx0[probe];
		const pbx1 = rowBx1[probe];
		if (pbx0 >= 0 && pbx1 > pbx0) {
			const inset = Math.min(ROOT_BOX_INSET_MAX, Math.floor((pbx1 - pbx0) * ROOT_BOX_INSET_FRAC));
			const x0 = pbx0 + inset;
			const x1 = pbx1 - inset;
			const bandEnd = bandStart + bandLen;
			prev.fill(0);
			let lineStart = -1;
			for (let y = 0; y < bandEnd; y++) {
				const rowStart = y * (stride + 1);
				if (!unfilterRow(raw, rowStart + 1, raw[rowStart], stride, channels, prev, cur)) {
					rootGlyphH = null;
					break;
				}
				prev.set(cur);
				if (y < bandStart) continue;
				let white = 0;
				for (let x = x0; x <= x1; x += 2) {
					if (!isStrongInk(cur, x * channels, channels, plte)) white++;
				}
				if (white > ROOT_TEXT_WHITE_MIN) {
					if (lineStart < 0) lineStart = y;
				} else if (lineStart >= 0) {
					const len = y - lineStart;
					if (len >= ROOT_LINE_MIN_ROWS && (rootGlyphH === null || len > rootGlyphH)) {
						rootGlyphH = len;
					}
					lineStart = -1;
				}
			}
			// Close a text group running to the band's last row.
			if (lineStart >= 0) {
				const len = bandEnd - lineStart;
				if (len >= ROOT_LINE_MIN_ROWS && (rootGlyphH === null || len > rootGlyphH)) {
					rootGlyphH = len;
				}
			}
		}
	}
	if (maxY < 0) return null;
	return {
		w: maxX - minX + 1,
		h: maxY - minY + 1,
		rootGlyphH,
	};
}

/**
 * Inflate a zlib stream (PNG IDAT payload) via the native
 * DecompressionStream — asynchronous and off the main thread. Returns null
 * when the API is unavailable or the stream is malformed.
 *
 * fflate's own inflater fails on XMind's exported zlib streams ("invalid
 * block type") while every native decoder handles them, hence the platform
 * API. Obsidian desktop is Electron, where DecompressionStream is available.
 */
async function zlibInflate(data: Uint8Array): Promise<Uint8Array | null> {
	if (typeof DecompressionStream !== 'function') return null;
	try {
		const stream = new Blob([data as BlobPart])
			.stream()
			.pipeThrough(new DecompressionStream('deflate'));
		const buf = await new Response(stream).arrayBuffer();
		return new Uint8Array(buf);
	} catch {
		return null;
	}
}

/**
 * Decode a thumbnail PNG just enough to measure the bounding box of
 * non-background pixels.
 *
 * XMind scales map content to fill its fixed thumbnail canvas, so the bbox
 * reveals the map's true internal scale (image px per row) that node counts
 * alone cannot. IDAT decompression runs via DecompressionStream; unfiltering
 * and the scan run on the main thread (~tens of ms once per file, cached
 * after). Returns null for JPEG thumbnails or anything undecodable — callers
 * fall back to the legacy count-based table.
 */
export async function measureContentBBox(png: Uint8Array): Promise<ContentBBox | null> {
	const layout = parsePngLayout(png);
	if (!layout) return null;
	let total = 0;
	for (const chunk of layout.idat) total += chunk.length;
	const zdata = new Uint8Array(total);
	let offset = 0;
	for (const chunk of layout.idat) {
		zdata.set(chunk, offset);
		offset += chunk.length;
	}
	const raw = await zlibInflate(zdata);
	if (!raw) return null;
	try {
		return scanBBox(layout, raw);
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------------------
// Scale computation
// ---------------------------------------------------------------------------

/**
 * Inline target: the note's h2 glyph height in CSS px, read from Obsidian's
 * CSS variables so user font settings are respected. Falls back to the
 * default 1.6em × 16px when the variables are unavailable.
 */
function inlineTargetGlyphPx(): number {
	try {
		const style = getComputedStyle(document.body);
		const raw = style.getPropertyValue('--h2-size').trim();
		const h2Px = raw.endsWith('em')
			? parseFloat(raw) * (parseFloat(style.getPropertyValue('--font-text-size')) || 16)
			: parseFloat(raw);
		if (Number.isFinite(h2Px) && h2Px > 0) {
			return h2Px * GLYPH_TO_FONT_RATIO;
		}
	} catch {
		/* no styled document available */
	}
	return FALLBACK_H2_FONT_PX * GLYPH_TO_FONT_RATIO;
}

/**
 * Inline shrink factor for sparse maps, relative to the CSS-fit size.
 *
 * `noteWidth` is the measured container width (or the estimate while
 * detached). Returns null when no shrink can be determined — the caller
 * leaves the CSS fit untouched.
 */
export function computeInlineShrink(
	metrics: MapMetrics,
	imgW: number,
	imgH: number,
	viewerHeight: number,
	noteWidth: number
): number | null {
	if (metrics.bboxH && metrics.rows && imgW > 0 && imgH > 0) {
		const fit = Math.min(noteWidth / imgW, viewerHeight / imgH);
		const row = metrics.bboxH / metrics.rows;
		const glyphFit = fit * row * ROOT_GLYPH_ROW_RATIO;
		return Math.min(1, inlineTargetGlyphPx() / glyphFit);
	}
	if (metrics.rows && metrics.depth) {
		return legacyFitScale(metrics.rows, metrics.depth);
	}
	return null;
}

/**
 * Fullscreen shrink factor for sparse maps, relative to the contain fit.
 *
 * The fit scale cancels out of the formula (the target scales with the
 * image, just like the fit does), so the result depends only on the map's
 * own internal scale — identical across window sizes, with the absolute size
 * following the window through the contain fit.
 *
 * When the pixel scan measured the root's text glyphs, the criterion
 * normalizes them to ≈heading-1 size (FULLSCREEN_ROOT_GLYPH_TARGET_PX);
 * otherwise it falls back to the row-based estimate via φ.
 */
export function computeFullscreenShrink(metrics: MapMetrics, imgH: number): number | null {
	const scale = imgH > 0 ? imgH / REFERENCE_CANVAS_HEIGHT : 1;
	if (metrics.rootGlyphH && metrics.rootGlyphH >= ROOT_LINE_MIN_ROWS) {
		return Math.min(1, (FULLSCREEN_ROOT_GLYPH_TARGET_PX * scale) / metrics.rootGlyphH);
	}
	if (metrics.bboxH && metrics.rows && imgH > 0) {
		const target = FULLSCREEN_ROW_TARGET_PX * scale;
		return Math.min(1, target / (ROOT_GLYPH_ROW_RATIO * (metrics.bboxH / metrics.rows)));
	}
	if (metrics.rows) {
		return legacyHeightScale(metrics.rows);
	}
	return null;
}

// ---------------------------------------------------------------------------
// Legacy count-based fallback
// ---------------------------------------------------------------------------

/**
 * Legacy anchor table, kept only for thumbnails without pixel metrics
 * (JPEG): user-tuned shrink fractions by leaf-row count and depth. PNG
 * thumbnails use the measured model above.
 */
const LEGACY_SCALE_MAX_ROWS = 5;
const LEGACY_SCALE_MAX_DEPTH = 3;
const LEGACY_ROWS_BASE = 0.6; // scale at height (leaf rows) = 3
const LEGACY_ROWS_STEP = 0.1; // per-row slope: 3 → 60%, 5 → 80%
const LEGACY_DEPTH_BASE = 0.8; // scale at depth = 3
const LEGACY_DEPTH_STEP = 0.15; // per-level slope: 3 → 80%, 2 → 65%, 1 → 50%
// Fullscreen-only: the vertical fill curve extends past the inline
// threshold with a gentler slope (5 → 80%, 10 → 95%) before maps fill the
// canvas completely.
const LEGACY_HEIGHT_MAX_ROWS = 10;
const LEGACY_HEIGHT_TAIL_STEP = 0.03;

function legacyHeightScale(rows: number): number | null {
	if (rows > LEGACY_HEIGHT_MAX_ROWS) return null;
	const base = LEGACY_ROWS_BASE + (Math.max(rows, 1) - 3) * LEGACY_ROWS_STEP;
	if (rows <= LEGACY_SCALE_MAX_ROWS) return base;
	return Math.min(
		0.95,
		LEGACY_ROWS_BASE + (LEGACY_SCALE_MAX_ROWS - 3) * LEGACY_ROWS_STEP
			+ (rows - LEGACY_SCALE_MAX_ROWS) * LEGACY_HEIGHT_TAIL_STEP
	);
}

function legacyFitScale(rows: number, depth: number): number | null {
	if (rows > LEGACY_SCALE_MAX_ROWS || depth > LEGACY_SCALE_MAX_DEPTH) return null;
	const scaleDepth = LEGACY_DEPTH_BASE + (Math.max(depth, 1) - 3) * LEGACY_DEPTH_STEP;
	return Math.max(legacyHeightScale(rows) as number, scaleDepth);
}
