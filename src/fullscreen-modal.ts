import { App, Modal } from 'obsidian';
import { attachPanZoom } from './pan-zoom';
import { createThumbnailImg, ThumbnailEntry } from './xmind-thumbnail';
import { computeFullscreenShrink } from './xmind-scale';

/**
 * Near-fullscreen viewer for an XMind thumbnail.
 *
 * The canvas fills the whole modal; the image is displayed "contained" (the
 * whole map visible — nodes stay on screen instead of panning off), scaled
 * down further by the fullscreen sparse-map factor for maps with few rows.
 * Drag pan, Ctrl/Cmd+wheel zoom and double-click reset give access to the
 * rest (reset returns to this default view). Touch pan is enabled here
 * because a modal has no page scrolling to interfere with.
 *
 * The size is explicit px (exempt from the CSS fit by the fullscreen
 * stylesheet rules) so a window resize recomputes it via the ResizeObserver;
 * the pan/zoom transform survives, and double-click returns to the fresh fit.
 */
export class FullscreenThumbnailModal extends Modal {
	private detachPanZoom: (() => void) | null = null;
	private resizeObserver: ResizeObserver | null = null;

	constructor(
		app: App,
		private entry: ThumbnailEntry,
		private fileName: string,
		private autoFit: boolean
	) {
		super(app);
	}

	onOpen(): void {
		this.modalEl.addClass('xmind-fullscreen-modal');
		this.contentEl.addClass('xmind-fullscreen-content');

		const container = this.contentEl.createDiv({ cls: 'xmind-viewer-thumbnail xmind-fullscreen-canvas' });
		const img = createThumbnailImg(this.entry.url, this.fileName, this.entry.width, this.entry.height);
		container.appendChild(img);
		this.detachPanZoom = attachPanZoom(container, img, { allowTouch: true, showZoomSlider: true });

		// Size the image to "contain" (whole map visible) scaled by the
		// sparse-map shrink. The modal is already in the DOM when onOpen
		// runs, so the laid-out canvas is measurable. When the image
		// dimensions are not yet known (uncached file), sizing completes on
		// load.
		const applySize = (): void => {
			const cw = container.clientWidth;
			const ch = container.clientHeight;
			const w = img.naturalWidth || this.entry.width;
			const h = img.naturalHeight || this.entry.height;
			if (!cw || !ch || !w || !h) return;
			const fit = Math.min(cw / w, ch / h);
			const shrink = this.autoFit ? (computeFullscreenShrink(this.entry.metrics, h) ?? 1) : 1;
			img.setCssProps({
				width: `${Math.round(w * fit * shrink)}px`,
				height: `${Math.round(h * fit * shrink)}px`,
			});
		};
		applySize();
		img.addEventListener('load', applySize, { once: true });

		// Re-fit when the window (and with it the modal canvas) resizes.
		this.resizeObserver = new ResizeObserver(applySize);
		this.resizeObserver.observe(container);
	}

	onClose(): void {
		this.detachPanZoom?.();
		this.detachPanZoom = null;
		this.resizeObserver?.disconnect();
		this.resizeObserver = null;
		this.contentEl.empty();
	}
}
