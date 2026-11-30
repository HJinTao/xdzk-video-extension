const TEXT_INPUT_TYPES = new Set(["text", "search", "number", "email", "password", "tel", "url"]);
const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta"]);
const NON_TEXT_CONTROL_SELECTOR = [
  "button",
  "summary",
  "a",
  "label",
  'input[type="radio"]',
  'input[type="checkbox"]',
  'input[type="range"]',
  'input[type="button"]',
  '[role="button"]',
  '[role="option"]',
  '[role="radio"]',
  '[role="combobox"]',
  ".art-video-player"
].join(", ");

export function isEditableTarget(target) {
  const ElementCtor = target?.ownerDocument?.defaultView?.Element || globalThis.Element;
  if (!ElementCtor || !(target instanceof ElementCtor)) return false;
  if (target.isContentEditable) return true;
  if (target.matches("textarea, select")) return true;
  return target.matches("input") && target.id !== "timeline";
}

function isDirectTextInput(node) {
  if (!node) return false;
  if (node.isContentEditable) return true;
  if (node.matches("textarea")) return true;
  if (!node.matches("input")) return false;
  const type = (node.getAttribute("type") || "text").toLowerCase();
  return TEXT_INPUT_TYPES.has(type);
}

export function isTextInputTarget(target) {
  const ElementCtor = target?.ownerDocument?.defaultView?.Element || globalThis.Element;
  if (!ElementCtor || !(target instanceof ElementCtor)) return false;
  if (isDirectTextInput(target)) return true;
  if (target.closest?.("button")) return false;
  const label = /** @type {HTMLLabelElement | null} */ (target.closest?.("label"));
  return Boolean(label?.control && isDirectTextInput(label.control));
}

export function focusPlayer(doc) {
  const active = /** @type {HTMLElement | null} */ (doc.activeElement);
  const fs = doc.fullscreenElement;
  const target = /** @type {HTMLElement | null} */ (doc.querySelector(".screens"));
  if (target && (!fs || fs.contains(target)) && typeof target.focus === "function") {
    target.focus({ preventScroll: true });
    return;
  }
  if (active && active !== doc.body && typeof active.blur === "function") active.blur();
}

export function bindPlayerFocusGuard(doc) {
  const ElementCtor = doc.defaultView?.Element || globalThis.Element;
  let pointerActive = false;
  let lastPointerAt = 0;
  let downOnNonTextControl = false;
  let releaseTimer = null;

  const isControl = (node) => Boolean(
    ElementCtor && node instanceof ElementCtor && !isTextInputTarget(node) && node.closest(NON_TEXT_CONTROL_SELECTOR)
  );

  const isPointerEvent = (event) => {
    if (event && typeof event.detail === "number" && event.detail > 0) return true;
    return pointerActive && Date.now() - lastPointerAt < 1000;
  };

  const onPointerDown = (event) => {
    pointerActive = true;
    lastPointerAt = Date.now();
    downOnNonTextControl = isControl(event.target);
  };

  const onKeyDown = (event) => {
    if (!MODIFIER_KEYS.has(event.key)) {
      pointerActive = false;
      downOnNonTextControl = false;
    }
  };

  const onClick = (event) => {
    if (!isPointerEvent(event)) return;
    if (isTextInputTarget(event.target)) return;
    if (isControl(event.target) || isControl(doc.activeElement)) {
      focusPlayer(doc);
    }
  };

  const onChange = (event) => {
    if (!pointerActive) return;
    if (isTextInputTarget(event.target)) return;
    const target = event.target;
    if (ElementCtor && target instanceof ElementCtor && target.matches('input[type="radio"], input[type="checkbox"], input[type="range"]')) {
      focusPlayer(doc);
    }
  };

  const onPointerUp = () => {
    if (!downOnNonTextControl) return;
    downOnNonTextControl = false;
    lastPointerAt = Date.now();
    if (releaseTimer) clearTimeout(releaseTimer);
    releaseTimer = setTimeout(() => {
      releaseTimer = null;
      if (!pointerActive) return;
      if (isControl(doc.activeElement)) focusPlayer(doc);
    }, 0);
  };

  doc.addEventListener("pointerdown", onPointerDown, true);
  doc.addEventListener("mousedown", onPointerDown, true);
  doc.addEventListener("keydown", onKeyDown, true);
  doc.addEventListener("click", onClick);
  doc.addEventListener("change", onChange);
  doc.addEventListener("pointerup", onPointerUp, true);
  doc.addEventListener("mouseup", onPointerUp, true);

  return {
    isPointerEvent,
    focusPlayer: () => focusPlayer(doc),
    destroy() {
      if (releaseTimer) {
        clearTimeout(releaseTimer);
        releaseTimer = null;
      }
      doc.removeEventListener("pointerdown", onPointerDown, true);
      doc.removeEventListener("mousedown", onPointerDown, true);
      doc.removeEventListener("keydown", onKeyDown, true);
      doc.removeEventListener("click", onClick);
      doc.removeEventListener("change", onChange);
      doc.removeEventListener("pointerup", onPointerUp, true);
      doc.removeEventListener("mouseup", onPointerUp, true);
    }
  };
}

export function bindPlayerShortcuts(doc, {
  getEngine,
  onTogglePlayback,
  onSeekDelta,
  onVolumeDelta,
  onToggleFullscreen = undefined,
  onToggleMute = undefined,
  onToggleCaptions = undefined,
  onSwapViews = undefined,
  onTogglePlaylist = undefined,
  onStepRate = undefined,
  onResetRate = undefined
}) {
  const ElementCtor = doc.defaultView?.Element || globalThis.Element;
  const onKeyDown = (event) => {
    if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target;
    if (isEditableTarget(target)) return;
    if (event.code === "KeyL" && !event.shiftKey) {
      if (onTogglePlaylist?.()) event.preventDefault();
      return;
    }
    const engine = getEngine();
    if (!engine?.range()) return;
    if (event.code === "ArrowRight" || event.code === "ArrowLeft") {
      event.preventDefault();
      const step = event.shiftKey ? 10 : 5;
      onSeekDelta(event.code === "ArrowRight" ? step : -step);
      return;
    }
    if (event.code === "Space") {
      if (ElementCtor && target instanceof ElementCtor && target.matches("a, summary, button:not(#play):not(#back):not(#forward)")) return;
      event.preventDefault();
      onTogglePlayback();
      return;
    }
    if ((event.code === "ArrowUp" || event.code === "ArrowDown") && engine.audio >= 0) {
      if (ElementCtor && target instanceof ElementCtor && target.matches("button, a, summary")) return;
      event.preventDefault();
      onVolumeDelta(event.code === "ArrowUp" ? 0.1 : -0.1);
      return;
    }
    if ((event.code === "BracketLeft" && !event.shiftKey) || (event.code === "Comma" && event.shiftKey)) {
      if (onStepRate) { event.preventDefault(); onStepRate(-1); }
      return;
    }
    if ((event.code === "BracketRight" && !event.shiftKey) || (event.code === "Period" && event.shiftKey)) {
      if (onStepRate) { event.preventDefault(); onStepRate(1); }
      return;
    }
    if (event.shiftKey) return;
    if (event.code === "Backslash") {
      if (onResetRate) { event.preventDefault(); onResetRate(); }
      return;
    }
    if (event.code === "KeyF") {
      if (onToggleFullscreen) { event.preventDefault(); onToggleFullscreen(); }
      return;
    }
    if (event.code === "KeyM") {
      if (onToggleMute) { event.preventDefault(); onToggleMute(); }
      return;
    }
    if (event.code === "KeyC") {
      if (onToggleCaptions?.()) event.preventDefault();
      return;
    }
    if (event.code === "KeyS") {
      if (onSwapViews?.()) event.preventDefault();
    }
  };
  doc.addEventListener("keydown", onKeyDown);
  return () => doc.removeEventListener("keydown", onKeyDown);
}
