import { App, Modal } from 'obsidian';
import { attachPanZoom } from './pan-zoom';
import { createThumbnailImg, ThumbnailEntry } from './xmind-thumbnail';

/** Default fullscreen image height: fills a hypothetical 500px viewer. */
const FULLSCREEN_IMAGE_HEIGHT = 500;

/**
 * Near-fullscreen viewer for an XMind thumbnail.
 *
 * The canvas fills the whole modal; the IMAGE defaults to the size it would
 * have filling a 500px viewer — visibly larger than the auto-fit-shrunk
 * inline canvas, while drag pan, Ctrl/Cmd+wheel zoom and double-click reset
 * give access to the rest (reset returns to this 500px view). Touch pan is
 * enabled here because a modal has no page scrolling to interfere with.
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
		// Default image size = filling a 500px viewer: height is the binding
		// dimension in the roomy modal, so a fixed 500px height reproduces the
		// default viewer size. Exempt from the CSS fit so a wide map overflows
		// the canvas horizontally and pans instead of shrinking below it.
		img.setCssProps({ height: `${FULLSCREEN_IMAGE_HEIGHT}px` });
		container.appendChild(img);
		this.detachPanZoom = attachPanZoom(container, img, { allowTouch: true });
	}

	onClose(): void {
		this.detachPanZoom?.();
		this.detachPanZoom = null;
		this.contentEl.empty();
	}
}
