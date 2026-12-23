import { App, Modal } from 'obsidian';
import { attachPanZoom } from './pan-zoom';
import { createThumbnailImg, ThumbnailEntry } from './xmind-thumbnail';

/**
 * Near-fullscreen viewer for an XMind thumbnail.
 *
 * The canvas keeps the configured viewer height (default 500px) so opening
 * the modal shows the map at its unshrunk fit size — visibly larger than the
 * auto-fit-shrunk inline canvas — while drag pan, Ctrl/Cmd+wheel zoom and
 * double-click reset give access to the rest. Touch pan is enabled here
 * because a modal has no page scrolling to interfere with.
 */
export class FullscreenThumbnailModal extends Modal {
	private detachPanZoom: (() => void) | null = null;

	constructor(
		app: App,
		private entry: ThumbnailEntry,
		private fileName: string,
		private viewerHeight: string
	) {
		super(app);
	}

	onOpen(): void {
		this.modalEl.addClass('xmind-fullscreen-modal');
		this.contentEl.addClass('xmind-fullscreen-content');

		const container = this.contentEl.createDiv({ cls: 'xmind-viewer-thumbnail xmind-fullscreen-canvas' });
		container.style.height = this.viewerHeight;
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
