import { setIcon } from 'obsidian';
import { t } from './i18n';

/** Zoom limits relative to the fitted view: 0.5× (zoomed-out overview) to 2×. */
const MIN_SCALE = 0.5;
const MAX_SCALE = 2;
/** Wheel deltaY → zoom exponent. One notch (~100px deltaY) ≈ ×1.17. */
const ZOOM_SPEED = 0.0015;
/** Pointer movement (px) above which a press becomes a pan instead of a click. */
const DRAG_THRESHOLD_PX = 4;
/** Right double-click detection (native dblclick only fires for the primary button). */
const DOUBLE_CLICK_MS = 500;
const DOUBLE_CLICK_RADIUS_PX = 8;

interface FitMeasure {
	/** Layout (unscaled) size of the image at scale 1. */
	w: number;
	h: number;
}

/**
 * Turn `container` into a pan/zoom canvas around `img`.
 *
 * The image is wrapped in a transform layer; pan/zoom only ever changes the
 * layer's transform so layout never reflows. Interactions:
 *   - left-drag or right-drag → pan (right-drag matches XMind's gesture;
 *     touch too when `allowTouch` is set)
 *   - Ctrl/Cmd + wheel → zoom anchored at the cursor (0.5×–2× of fit)
 *   - double-click (left or right button) → reset to the initial fit state
 *   - corner reset button → same, for discoverability
 *
 * Natural single clicks are suppressed: with drag-to-pan on the same
 * surface, a click fires on nearly every pan attempt, and Obsidian's
 * built-in image Lightbox would mis-trigger constantly. Must run in the
 * capture phase to beat both target-phase listeners on the <img> and
 * document-level delegated handlers. The reset button is exempt — a
 * stopPropagation there would prevent its own listener from running.
 *
 * Fit size and image natural size are measured lazily at gesture time, so
 * attaching works on elements that are not yet laid out (Obsidian's
 * post-processor runs on detached elements) and needs no rAF wait loop.
 *
 * Returns a cleanup function that removes all listeners.
 */
export function attachPanZoom(
	container: HTMLElement,
	img: HTMLImageElement,
	options: { allowTouch?: boolean; showZoomSlider?: boolean } = {}
): () => void {
	// Wrap the image in a transform layer. Flex centering reproduces the
	// previous "centered in a white viewport" layout; the letterbox shows
	// the container's white background.
	const layer = createDiv('xmind-viewer-pan-layer');
	img.parentNode?.insertBefore(layer, img);
	layer.appendChild(img);

	// Reset affordance: hidden while at the initial fit state, fades in
	// once the view has been panned or zoomed.
	const resetBtn = createDiv('xmind-viewer-reset-btn');
	resetBtn.title = t('ui.resetView');
	resetBtn.setAttribute('aria-label', t('ui.resetView'));
	setIcon(resetBtn, 'maximize');
	container.appendChild(resetBtn);

	// Optional zoom indicator (fullscreen only): a slider whose midpoint is
	// the default fit (scale 1). The lower half spans MIN_SCALE→1 and the
	// upper half 1→MAX_SCALE, log-scaled within each half so equal slider
	// travel gives equal zoom ratios. The wrapper is positioning-only; the
	// range input keeps Obsidian's native `.slider` styling (track + accent
	// fill).
	const zoomControl = options.showZoomSlider ? createDiv('xmind-viewer-zoom-control') : null;
	const slider = zoomControl
		? zoomControl.createEl('input', {
			cls: 'xmind-viewer-zoom-slider slider',
			type: 'range',
			attr: {
				min: '0',
				max: '1',
				step: '0.001',
				'aria-label': t('ui.zoomLevel'),
				title: t('ui.zoomLevel'),
			},
		})
		: null;
	if (zoomControl) container.appendChild(zoomControl);

	const scaleToSlider = (s: number): number => {
		if (s <= 1) return 0.5 * (1 - Math.log(s) / Math.log(MIN_SCALE));
		return 0.5 * (1 + Math.log(s) / Math.log(MAX_SCALE));
	};
	const sliderToScale = (p: number): number => {
		if (p <= 0.5) return Math.exp(Math.log(MIN_SCALE) * (1 - 2 * p));
		return Math.exp(Math.log(MAX_SCALE) * (2 * p - 1));
	};

	const setSliderPos = (p: number): void => {
		if (!slider) return;
		slider.value = String(p);
		// Drives Obsidian's native .slider accent fill up to the thumb.
		slider.style.setProperty('--slider-fill-ratio', String(p));
	};

	let scale = 1;
	let tx = 0;
	let ty = 0;
	// Cached from the latest gesture; null until the image has laid out.
	let fit: FitMeasure | null = null;
	// Slider rAF handle while mirroring the reset transition.
	let sliderAnim: number | null = null;

	// Initialize the native .slider fill (its --slider-fill-ratio defaults to 0,
	// which would leave the accent fill stuck at the left edge until the first
	// gesture updates it).
	setSliderPos(scaleToSlider(scale));

	const cancelSliderAnim = (): void => {
		if (sliderAnim !== null) {
			cancelAnimationFrame(sliderAnim);
			sliderAnim = null;
		}
	};

	const apply = (): void => {
		layer.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
		const transformed = Math.abs(scale - 1) > 0.001 || Math.abs(tx) > 0.5 || Math.abs(ty) > 0.5;
		container.toggleClass('is-transformed', transformed);
		// Upscaling beyond the source resolution is the only case where
		// image-rendering has a visible effect; keep pixels crisp there.
		if (fit && img.naturalWidth > 0) {
			img.toggleClass('xmind-viewer-thumbnail-pixelated', scale * fit.w >= img.naturalWidth);
		}
		if (slider && sliderAnim === null) {
			setSliderPos(scaleToSlider(scale));
		}
	};

	// Mirror the reset's 250ms ease-out on the slider thumb so it glides back
	// to the midpoint instead of snapping while the canvas animates.
	const animateSlider = (from: number, to: number): void => {
		if (!slider) return;
		cancelSliderAnim();
		if (window.matchMedia('(prefers-reduced-motion: reduce)').matches || from === to) {
			setSliderPos(to);
			return;
		}
		const start = performance.now();
		const duration = 250;
		setSliderPos(from);
		const step = (now: number): void => {
			const p = Math.min(1, (now - start) / duration);
			const eased = 1 - Math.pow(1 - p, 3);
			setSliderPos(from + (to - from) * eased);
			sliderAnim = p < 1 ? window.requestAnimationFrame(step) : null;
		};
		sliderAnim = window.requestAnimationFrame(step);
	};

	const measureFit = (): FitMeasure | null => {
		const w = img.offsetWidth;
		const h = img.offsetHeight;
		if (!w || !h) return null;
		return { w, h };
	};

	const zoomAt = (clientX: number, clientY: number, nextScale: number): void => {
		fit = measureFit();
		if (!fit) return;
		const rect = container.getBoundingClientRect();
		const cx = clientX - rect.left;
		const cy = clientY - rect.top;
		// Keep the image point under the cursor fixed while the scale changes.
		// The transform scales the whole pan layer (origin 0 0), so the
		// image's flex-centering offset scales along with it and cancels out
		// of the anchor equation — the anchor involves only the cursor and
		// the current translate/scale. Derivation: an image point u renders
		// at t + s·(b + u); solving for the translate t' that keeps the
		// cursor's image point fixed at the new scale s' gives
		// t' = c + (s'/s)·(t − c), with no b term.
		const prevScale = scale;
		scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, nextScale));
		const ratio = scale / prevScale;
		tx = cx + ratio * (tx - cx);
		ty = cy + ratio * (ty - cy);
		apply();
	};

	const reset = (): void => {
		const fromSlider = slider ? scaleToSlider(scale) : null;
		const toSlider = scaleToSlider(1);
		scale = 1;
		tx = 0;
		ty = 0;
		// Animate this reset with a short ease-out. The transition class is
		// dropped when the animation ends or a new gesture starts (see
		// takeOverFromAnimation), so drag/wheel keep their direct,
		// per-event transforms.
		container.addClass('is-resetting');
		cancelSliderAnim();
		apply();
		if (slider && fromSlider !== null) animateSlider(fromSlider, toSlider);
	};

	// Snap the logical state to wherever the reset animation currently
	// renders, so a gesture started mid-animation continues from the
	// visual position instead of jumping to the reset target.
	const takeOverFromAnimation = (): void => {
		if (!container.hasClass('is-resetting')) return;
		const t = getComputedStyle(layer).transform;
		if (t === 'none') {
			scale = 1;
			tx = 0;
			ty = 0;
		} else {
			const m = new DOMMatrixReadOnly(t);
			scale = m.a;
			tx = m.e;
			ty = m.f;
		}
		container.removeClass('is-resetting');
		cancelSliderAnim();
		// Write the snapped state back immediately: removing the transition
		// class makes the computed transform snap to the (stale) inline
		// style on the next frame, which would visually jump. Applying in
		// the same tick keeps the rendered position continuous.
		apply();
	};

	// Block clicks within the canvas so panning never mis-triggers
	// Obsidian's built-in image Lightbox (it opens on single clicks of any
	// reading-view <img>). The reset button and zoom slider are exempt — a
	// stopPropagation here would prevent their own listeners from running.
	const onClick = (e: MouseEvent): void => {
		const target = e.target as Node;
		if (resetBtn.contains(target)) return;
		if (zoomControl?.contains(target)) return;
		e.stopPropagation();
	};

	// Double-click resets the view to its initial fit state.
	const onDblClick = (e: MouseEvent): void => {
		e.preventDefault();
		reset();
	};

	// Drag-to-pan state
	let pointerId: number | null = null;
	let startX = 0;
	let startY = 0;
	let startTx = 0;
	let startTy = 0;
	let panning = false;
	// Last plain right-click, for double-click detection.
	let lastRightClickAt = 0;
	let lastRightClickX = 0;
	let lastRightClickY = 0;

	const onPointerDown = (e: PointerEvent): void => {
		// Inline canvases leave touch to Obsidian's native scrolling; only
		// the fullscreen modal (no page to scroll) opts into touch pan.
		if (e.pointerType === 'touch' && !options.allowTouch) return;
		if (e.button !== 0 && e.button !== 2) return;
		// One gesture at a time — don't clobber an active pan.
		if (pointerId !== null) return;
		// A gesture takes over from a possibly running reset animation.
		takeOverFromAnimation();
		pointerId = e.pointerId;
		startX = e.clientX;
		startY = e.clientY;
		startTx = tx;
		startTy = ty;
		panning = false;
	};

	const onPointerMove = (e: PointerEvent): void => {
		if (pointerId === null || e.pointerId !== pointerId) return;
		const dx = e.clientX - startX;
		const dy = e.clientY - startY;
		if (!panning) {
			if (dx * dx + dy * dy < DRAG_THRESHOLD_PX * DRAG_THRESHOLD_PX) return;
			panning = true;
			// Capture only once the gesture is a confirmed drag, so the
			// click that follows a real pan is retargeted to the container.
			// The pointer may already be gone (e.g. released mid-frame),
			// so tolerate failure.
			try {
				container.setPointerCapture(e.pointerId);
			} catch {
				/* pointer no longer active — pan without capture */
			}
			container.addClass('is-panning');
		}
		tx = startTx + dx;
		ty = startTy + dy;
		apply();
	};

	const onPointerEnd = (e: PointerEvent): void => {
		if (pointerId === null || e.pointerId !== pointerId) return;
		pointerId = null;
		if (e.button === 2 && !panning) {
			// Right double-click → reset. Detected manually because native
			// dblclick only fires for the primary button; the context menu
			// is suppressed (see onContextMenu) so the second click of the
			// pair always reaches the canvas.
			const now = performance.now();
			const dx = e.clientX - lastRightClickX;
			const dy = e.clientY - lastRightClickY;
			const isDouble = now - lastRightClickAt < DOUBLE_CLICK_MS
				&& dx * dx + dy * dy <= DOUBLE_CLICK_RADIUS_PX * DOUBLE_CLICK_RADIUS_PX;
			lastRightClickAt = now;
			lastRightClickX = e.clientX;
			lastRightClickY = e.clientY;
			if (isDouble) reset();
		}
		if (panning) {
			panning = false;
			container.removeClass('is-panning');
			if (container.hasPointerCapture(e.pointerId)) {
				container.releasePointerCapture(e.pointerId);
			}
		}
	};

	// The browser context menu would interrupt right-drag pan (it opens on
	// press on Windows/Linux) and swallow the second click of a right
	// double-click reset (it opens on release on macOS), so it is
	// suppressed on the canvas entirely. A custom menu can be added later
	// if a right-click action is ever wanted — the browser default offers
	// nothing canvas-specific.
	const onContextMenu = (e: MouseEvent): void => {
		e.preventDefault();
	};

	const onWheel = (e: WheelEvent): void => {
		if (!(e.ctrlKey || e.metaKey) || !e.deltaY) return;
		// Must preventDefault or the browser/Obsidian page-zooms instead.
		e.preventDefault();
		// Zooming is continuous; it must not inherit a reset's transition.
		takeOverFromAnimation();
		zoomAt(e.clientX, e.clientY, scale * Math.exp(-e.deltaY * ZOOM_SPEED));
	};

	const onResetClick = (e: MouseEvent): void => {
		e.stopPropagation();
		reset();
	};

	// Dragging the slider zooms around the canvas center, matching the
	// wheel zoom's clamping limits.
	const onSliderInput = (): void => {
		if (!slider) return;
		takeOverFromAnimation();
		const rect = container.getBoundingClientRect();
		zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, sliderToScale(parseFloat(slider.value)));
	};

	// Slider interactions must not reach the canvas's pan/click/double-click
	// handlers.
	const stopCanvasEvents = (e: Event): void => {
		e.stopPropagation();
	};

	const onDragStart = (e: Event): void => {
		// Native image dragging would fight with drag-to-pan.
		e.preventDefault();
	};

	// Drop the reset transition class once the animation has finished, so
	// it never lingers onto a later transform change (e.g. the first wheel
	// step after a reset that had nothing to animate).
	const onTransitionEnd = (e: TransitionEvent): void => {
		if (e.propertyName === 'transform') container.removeClass('is-resetting');
	};

	const controller = new AbortController();
	const { signal } = controller;
	container.addEventListener('wheel', onWheel, { passive: false, signal });
	container.addEventListener('pointerdown', onPointerDown, { signal });
	container.addEventListener('pointermove', onPointerMove, { signal });
	container.addEventListener('pointerup', onPointerEnd, { signal });
	container.addEventListener('pointercancel', onPointerEnd, { signal });
	container.addEventListener('click', onClick, { capture: true, signal });
	container.addEventListener('contextmenu', onContextMenu, { signal });
	container.addEventListener('dblclick', onDblClick, { signal });
	img.addEventListener('dragstart', onDragStart, { signal });
	layer.addEventListener('transitionend', onTransitionEnd, { signal });
	resetBtn.addEventListener('click', onResetClick, { signal });
	if (zoomControl) {
		zoomControl.addEventListener('input', onSliderInput, { signal });
		zoomControl.addEventListener('pointerdown', stopCanvasEvents, { signal });
		zoomControl.addEventListener('dblclick', stopCanvasEvents, { signal });
	}

	return () => {
		cancelSliderAnim();
		controller.abort();
	};
}
