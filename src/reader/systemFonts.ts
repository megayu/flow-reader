import { invoke } from '@tauri-apps/api/core'
import { useEffect } from 'react'
import { create } from 'zustand'

interface FontFace {
  key: string
  full: string
  postscript: string
  width: number
  weightRange?: [number, number] | null
  nativeFamily?: string
  name: string
  weight: number
  style?: 'italic' | 'oblique'
}

export interface SystemFont {
  key: string
  name: string
  family: string
  css: string
}

function groupFonts(faces: FontFace[]) {
  const groups = new Map<string, FontFace[]>()
  for (const face of faces) {
    const key = face.key.toLowerCase()
    const group = groups.get(key)
    if (group) group.push(face)
    else groups.set(key, [face])
  }
  const families: SystemFont[] = []
  for (const group of groups.values()) {
    const first = group[0]
    if (!first) continue
    const { key, nativeFamily } = first
    const name = group.find((face) => face.name !== face.key)?.name ?? first.name
    if (nativeFamily && group.every((face) => face.nativeFamily === nativeFamily)) {
      families.push({ key, name, family: nativeFamily, css: '' })
    } else {
      const family = `flow-family-${key}`
      families.push({ key, name, family, css: group.map((face) => faceRule(face, family)).join('\n') })
    }
  }
  return families
}

const fontNameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

// Undefined means not requested; null means the catalog or legacy name was unavailable.
const useCatalog = create<{
  fonts?: SystemFont[] | null
  byName: ReadonlyMap<string, SystemFont | null>
}>(() => ({ byName: new Map() }))

let catalogRequest: Promise<void> | undefined
export function loadSystemFontCatalog() {
  catalogRequest ??= invoke<FontFace[]>('list_system_fonts')
    .then((faces) => {
      const fonts = groupFonts(faces)
      fonts.sort((a, b) => fontNameCollator.compare(a.name, b.name))
      useCatalog.setState({ fonts, byName: new Map(fonts.map((font) => [font.key.toLowerCase(), font])) })
    })
    .catch(() => {
      catalogRequest = undefined
      useCatalog.setState({ fonts: null })
    })
  return catalogRequest
}

const pendingLegacy = new Set<string>()
async function resolveLegacyFont(value: string) {
  const key = value.toLowerCase()
  if (pendingLegacy.has(key) || useCatalog.getState().byName.has(key)) return
  pendingLegacy.add(key)
  try {
    const name = await invoke<string | null>('resolve_legacy_font', { value }).catch(() => null)
    useCatalog.setState(({ byName }) => ({
      byName: new Map(byName).set(key, name ? (byName.get(name.toLowerCase()) ?? null) : null),
    }))
  } finally {
    pendingLegacy.delete(key)
  }
}

export function useFontSelection(primaryName?: string, secondaryName?: string, active = true) {
  const fonts = useCatalog((state) => state.fonts)
  const primary = useCatalog((state) => (primaryName ? state.byName.get(primaryName.toLowerCase()) : null))
  const secondary = useCatalog((state) => (secondaryName ? state.byName.get(secondaryName.toLowerCase()) : null))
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
    primaryMissing: !!primaryName && primary === null,
    secondaryMissing: !!secondaryName && secondary === null,
    ready: fonts === null || (primary !== undefined && secondary !== undefined),
  }
}

export function cssString(value: string) {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\a ').replaceAll('\r', '\\d ').replaceAll('\f', '\\c ')}"`
}

function faceRule(face: FontFace, family: string) {
  const names = [...new Set([face.postscript, face.full].filter(Boolean))]
  const sources = names.map((name) => `local(${cssString(name)})`).join(', ')
  const weight = face.weightRange?.join(' ') ?? face.weight
  return `@font-face { font-family: ${cssString(family)}; src: ${sources}; font-weight: ${weight}; font-style: ${face.style ?? 'normal'}; font-stretch: ${face.width}%; }`
}
