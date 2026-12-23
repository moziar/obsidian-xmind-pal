import { App, Modal } from 'obsidian';
import { attachPanZoom } from './pan-zoom';
import { createThumbnailImg, ThumbnailEntry } from './xmind-thumbnail';

/**
 * Near-fullscreen viewer for an XMind thumbnail.
 *
 * The inline canvas is height-limited (default 500px), which is cramped for
 * large mind maps. This modal gives the same pan/zoom canvas the whole
 * viewport instead — replacing Obsidian's image Lightbox, which only offers
 * centered +/- zoom with no panning.
 *
 * The image is rendered from the cached data URI, so opening is instant and
 * the interaction set (drag pan, Ctrl/Cmd+wheel zoom, double-click reset)
 * is identical to the inline canvas — same `attachPanZoom`, zero new
 * gestures to learn. Touch pan is enabled here because a modal has no page
 * scrolling to interfere with.
 */
export class FullscreenThumbnailModal extends Modal {
	private detachPanZoom: (() => void) | null = null;

	constructor(
		app: App,
		private entry: ThumbnailEntry,
		private fileName: string
	) {
		super(app);
	}

	onOpen(): void {
		this.modalEl.addClass('xmind-fullscreen-modal');
		this.contentEl.addClass('xmind-fullscreen-content');

		const container = this.contentEl.createDiv({ cls: 'xmind-viewer-thumbnail xmind-fullscreen-canvas' });
		const img = createThumbnailImg(this.entry.url, this.fileName, this.entry.width, this.entry.height);
		container.appendChild(img);
		this.detachPanZoom = attachPanZoom(container, img, { allowTouch: true });
	}

	onClose(): void {
		this.detachPanZoom?.();
		this.detachPanZoom = null;
		this.contentEl.empty();
	}
}
