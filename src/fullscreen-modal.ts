import { App, Modal } from 'obsidian';
import { attachPanZoom } from './pan-zoom';
import { createThumbnailImg, ThumbnailEntry } from './xmind-thumbnail';

/**
 * Near-fullscreen viewer for an XMind thumbnail.
 *
 * The canvas fills the whole modal; the IMAGE is scaled to the configured
 * viewer height (default 500px) as the default size — visibly larger than
 * the auto-fit-shrunk inline canvas, while drag pan, Ctrl/Cmd+wheel zoom
 * and double-click reset give access to the rest (reset returns to this
 * viewer-height view). Touch pan is enabled here because a modal has no
 * page scrolling to interfere with.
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
		const img = createThumbnailImg(this.entry.url, this.fileName, this.entry.width, this.entry.height);
		// Default image size = the configured viewer height (static sizing
		// lives in the fullscreen CSS scope); exempt from the CSS fit so a
		// wide map overflows the canvas horizontally and pans instead of
		// shrinking below the configured size.
		img.setCssProps({ height: this.viewerHeight });
		container.appendChild(img);
		this.detachPanZoom = attachPanZoom(container, img, { allowTouch: true });
	}

	onClose(): void {
		this.detachPanZoom?.();
		this.detachPanZoom = null;
		this.contentEl.empty();
	}
}
