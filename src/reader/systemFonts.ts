import { invoke } from '@tauri-apps/api/core'
import { useEffect } from 'react'
import { create } from 'zustand'

export interface SystemFont {
  source: { family: string } | { local: string }
  name: string
  weight?: number
  style?: 'italic' | 'oblique'
}

const fontNameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

// Undefined means not requested; null means the catalog or legacy name was unavailable.
const useCatalog = create<{
  fonts?: SystemFont[] | null
  byName: ReadonlyMap<string, SystemFont | null>
}>(() => ({ byName: new Map() }))

let catalogRequest: Promise<void> | undefined
export function loadSystemFontCatalog() {
  catalogRequest ??= invoke<SystemFont[]>('list_system_fonts')
    .then((fonts) => {
      fonts.sort((a, b) => fontNameCollator.compare(a.name, b.name))
      useCatalog.setState({ fonts, byName: new Map(fonts.map((font) => [font.name, font])) })
    })
    .catch(() => {
      catalogRequest = undefined
      useCatalog.setState({ fonts: null })
    })
  return catalogRequest
}

const pendingLegacy = new Set<string>()
async function resolveLegacyFont(value: string) {
  if (pendingLegacy.has(value) || useCatalog.getState().byName.has(value)) return
  pendingLegacy.add(value)
  try {
    const name = await invoke<string | null>('resolve_legacy_font', { value }).catch(() => null)
    useCatalog.setState(({ byName }) => ({
      byName: new Map(byName).set(value, name ? (byName.get(name) ?? null) : null),
    }))
  } finally {
    pendingLegacy.delete(value)
  }
}

export function useFontSelection(primaryName?: string, secondaryName?: string, active = true) {
  const fonts = useCatalog((state) => state.fonts)
  const primary = useCatalog((state) => (primaryName ? state.byName.get(primaryName) : null))
  const secondary = useCatalog((state) => (secondaryName ? state.byName.get(secondaryName) : null))
  useEffect(() => {
    if (!active || !(primaryName || secondaryName)) return
    if (fonts === undefined) void loadSystemFontCatalog()
    if (!fonts) return
    if (primaryName && primary === undefined) void resolveLegacyFont(primaryName)
    if (secondaryName && secondary === undefined) void resolveLegacyFont(secondaryName)
  }, [active, fonts, primaryName, primary, secondaryName, secondary])
  return {
    fonts: fonts ?? undefined,
    primary: primary ?? undefined,
    secondary: secondary ?? undefined,
    ready: fonts === null || (primary !== undefined && secondary !== undefined),
  }
}

export function cssString(value: string) {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\a ').replaceAll('\r', '\\d ').replaceAll('\f', '\\c ')}"`
}

export function renderFamily(font: SystemFont) {
  return 'family' in font.source ? font.source.family : `flow-local-${font.source.local}`
}

// A named static face is bound by the same rule in the picker and in each book.
export function fontFaceCss(font?: SystemFont) {
  if (!font || !('local' in font.source)) return ''
  const local = font.source.local
  const sources = local === font.name ? [local] : [local, font.name]
  return `@font-face { font-family: ${cssString(renderFamily(font))}; src: ${sources.map((name) => `local(${cssString(name)})`).join(', ')}; font-weight: ${font.weight ?? 400}; font-style: ${font.style ?? 'normal'}; }`
}
