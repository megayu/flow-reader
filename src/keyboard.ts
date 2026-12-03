const KEYBOARD_EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable="true"]'
const KEYBOARD_CAPTURE_SELECTOR = '[data-flow-keyboard-capture="true"]'
const KEYBOARD_BLOCKING_OVERLAY_SELECTOR = '[role="dialog"], [role="menu"]'

function eventTargetDocuments(target: EventTarget | null) {
  const doc = target instanceof Node && target.ownerDocument ? target.ownerDocument : document
  const parentDoc = doc.defaultView?.frameElement?.ownerDocument
  const docs = new Set<Document>()

  ;[doc, parentDoc, document].forEach((candidate) => {
    if (candidate) docs.add(candidate)
  })
  ;[...docs].forEach((candidate) => {
    candidate.querySelectorAll('iframe').forEach((frame) => {
      try {
        if (frame.contentDocument) docs.add(frame.contentDocument)
      } catch {
        // Ignore cross-origin frames.
      }
    })
  })

  return [...docs]
}

function keyboardTargetMatches(target: EventTarget | null, selector: string) {
  // Reader iframe elements have their own Element constructor.
  return !!(target && 'closest' in target && typeof target.closest === 'function' && target.closest(selector))
}

export function isEditableKeyboardTarget(target: EventTarget | null) {
  return keyboardTargetMatches(target, KEYBOARD_EDITABLE_SELECTOR)
}

export function isKeyboardCaptureTarget(target: EventTarget | null) {
  return keyboardTargetMatches(target, KEYBOARD_CAPTURE_SELECTOR)
}

export function hasBlockingKeyboardOverlay(target: EventTarget | null) {
  return eventTargetDocuments(target).some((doc) => doc.querySelector(KEYBOARD_BLOCKING_OVERLAY_SELECTOR))
}

export function hasKeyboardCaptureLayer(
  target: EventTarget | null,
  selectors: string[] = [],
  ignoredLayer?: Element | null,
) {
  const selector = [KEYBOARD_CAPTURE_SELECTOR, ...selectors].join(',')
  return eventTargetDocuments(target).some((doc) => {
    if (!ignoredLayer) return !!doc.querySelector(selector)
    return Array.from(doc.querySelectorAll(selector)).some((layer) => layer !== ignoredLayer)
  })
}

export function isGlobalKeyboardShortcutBlocked(e: KeyboardEvent) {
  return isEditableKeyboardTarget(e.target) || isKeyboardCaptureTarget(e.target) || hasBlockingKeyboardOverlay(e.target)
}

export function installReloadShortcut(target: Document, reload: () => Promise<void>) {
  const preventReload = (event: KeyboardEvent) => {
    if (!(event.metaKey || event.ctrlKey) || event.altKey) return
    if (event.code !== 'KeyR' && event.key.toLowerCase() !== 'r') return

    event.preventDefault()
    event.stopImmediatePropagation()
    if (
      event.repeat ||
      event.shiftKey ||
      isGlobalKeyboardShortcutBlocked(event) ||
      hasKeyboardCaptureLayer(event.target)
    ) {
      return
    }
    void reload().catch(console.error)
  }

  target.addEventListener('keydown', preventReload, true)
  return () => target.removeEventListener('keydown', preventReload, true)
}

export function installSettingsShortcut(target: Document, openSettings: () => void) {
  const handleShortcut = (event: KeyboardEvent) => {
    if (
      !(event.ctrlKey || event.metaKey) ||
      event.altKey ||
      event.shiftKey ||
      (event.key !== ',' && event.code !== 'Comma') ||
      isGlobalKeyboardShortcutBlocked(event)
    ) {
      return
    }

    event.preventDefault()
    event.stopPropagation()
    event.stopImmediatePropagation()
    openSettings()
  }

  target.addEventListener('keydown', handleShortcut, true)
  return () => target.removeEventListener('keydown', handleShortcut, true)
}
