import { invoke } from '@tauri-apps/api/core'
import { useEffect } from 'react'
import { create } from 'zustand'

export interface SystemFont {
  key: string
  name: string
  family: string
}

function groupFonts(entries: SystemFont[]) {
  const groups = new Map<string, SystemFont[]>()
  for (const entry of entries) {
    const key = entry.key.toLowerCase()
    const group = groups.get(key)
    if (group) group.push(entry)
    else groups.set(key, [entry])
  }
  const families: SystemFont[] = []
  for (const group of groups.values()) {
    const first = group[0]
    if (!first) continue
    const { key } = first
    const name = group.find((entry) => entry.name !== entry.key)?.name ?? first.name
    const family = group.find((entry) => entry.family.toLowerCase() === key.toLowerCase())?.family ?? first.family
    families.push({ key, name, family })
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
  catalogRequest ??= invoke<SystemFont[]>('list_system_fonts')
    .then((entries) => {
      const fonts = groupFonts(entries)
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
