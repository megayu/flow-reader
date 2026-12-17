function isPropertyBag(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function readRenditionLayout(rendition: unknown) {
  if (!isPropertyBag(rendition) || !isPropertyBag(rendition.session)) return

  const { layout } = rendition.session
  return isPropertyBag(layout) ? layout : undefined
}

function positiveWidth(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

export function getRenditionPageWidth(rendition: unknown) {
  return positiveWidth(readRenditionLayout(rendition)?.pageWidth)
}

function nonNegative(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

export function getReaderPageGeometry(rendition: unknown, container: HTMLElement) {
  const layout = readRenditionLayout(rendition)
  const divisor = (positiveWidth(layout?.divisor) ?? 1) > 1 ? 2 : 1
  const pageWidth = positiveWidth(layout?.pageWidth)
  const boundsWidth = container.getBoundingClientRect().width
  const width = Math.round(pageWidth ?? boundsWidth / divisor)
  if (!width) return

  const spread = pageWidth ? Math.round(pageWidth * divisor) : Math.round(boundsWidth)
  const spreadWidth = boundsWidth > 0 ? Math.min(Math.round(boundsWidth), spread) : spread
  const gap = nonNegative(layout?.gap) ?? 0
  const columnWidth =
    nonNegative(layout?.columnWidth) ?? (divisor > 1 ? Math.max((container.clientWidth - gap) / 2, 0) : width)
  return { width, spreadWidth, divisor, columnWidth, gap }
}
