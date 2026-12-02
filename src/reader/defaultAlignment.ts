const defaultAlignmentSheets = new WeakMap<Document, HTMLStyleElement>()

export function setDefaultJustification(doc: Document, enabled: boolean) {
  const sheet = defaultAlignmentSheets.get(doc)
  if (enabled && !sheet) {
    const style = doc.createElement('style')
    // The first layer lets even a layered book rule on the root take precedence.
    style.textContent = '@layer { :where(html) { text-align: justify; } }'
    doc.head.prepend(style)
    defaultAlignmentSheets.set(doc, style)
  } else if (!enabled && sheet) {
    sheet.remove()
    defaultAlignmentSheets.delete(doc)
  }
}

// Classification needs the book's alignment even when justification was enabled first.
export function withBookAlignment<T>(doc: Document, read: () => T): T {
  const sheet = defaultAlignmentSheets.get(doc)?.sheet
  if (!sheet || sheet.disabled) return read()

  sheet.disabled = true
  try {
    return read()
  } finally {
    sheet.disabled = false
  }
}
