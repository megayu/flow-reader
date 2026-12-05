import type { RenditionSpread } from '@flow/epub-engine/rendition'

import { resolveBookSpreadPolicy } from './spreadPolicy'

export type PageAppearance = 'cards' | 'book' | 'divider'
export type BackgroundImages = 'show' | 'hide'

export interface TypographyConfiguration {
  fontSize?: string
  fontWeight?: number
  fontFamily?: string
  secondaryFontFamily?: string
  lineHeight?: number
  textIndent?: number
  textAlign?: 'default' | 'justify'
  spread?: RenditionSpread
  backgroundImages?: BackgroundImages
  zoom?: number
  pageAppearance?: PageAppearance
}

export type TypographyDefaults = Omit<TypographyConfiguration, 'spread' | 'textAlign'>

// Missing overrides inherit settings. Null opts out of inheritance for a field.
export type BookTypographyOverrides = {
  [Key in keyof TypographyDefaults | 'textAlign']?: TypographyConfiguration[Key] | null
} & Pick<TypographyConfiguration, 'spread'>

export const originalTypography: Readonly<BookTypographyOverrides> = {
  textAlign: 'default',
  backgroundImages: 'show',
  zoom: null,
  fontFamily: null,
  secondaryFontFamily: null,
  fontSize: null,
  fontWeight: null,
  lineHeight: null,
  textIndent: null,
}

export const FONT_SIZE_MIN = 14
export const FONT_SIZE_MAX = 50
export const typographyNotificationKey = (bookId: string) => `typography:${bookId}`

export function resolveTypographyValue<T>(
  bookValue: NoInfer<T> | null | undefined,
  globalValue: T | undefined,
): T | undefined {
  return bookValue === null ? undefined : (bookValue ?? globalValue)
}

export function resolveBookTypography(
  overrides: BookTypographyOverrides | undefined,
  defaults: TypographyConfiguration,
  publicationSpread?: string | null,
  temporaryOverride?: TypographyConfiguration,
): TypographyConfiguration {
  return {
    textAlign: resolveTypographyValue(overrides?.textAlign, defaults.textAlign),
    backgroundImages: overrides?.backgroundImages ?? defaults.backgroundImages ?? 'show',
    fontSize: resolveTypographyValue(overrides?.fontSize, defaults.fontSize),
    fontFamily: resolveTypographyValue(overrides?.fontFamily, defaults.fontFamily),
    secondaryFontFamily: resolveTypographyValue(overrides?.secondaryFontFamily, defaults.secondaryFontFamily),
    fontWeight: resolveTypographyValue(overrides?.fontWeight, defaults.fontWeight),
    lineHeight: resolveTypographyValue(overrides?.lineHeight, defaults.lineHeight),
    textIndent: resolveTypographyValue(overrides?.textIndent, defaults.textIndent),
    zoom: resolveTypographyValue(overrides?.zoom, defaults.zoom),
    pageAppearance: resolveTypographyValue(overrides?.pageAppearance, defaults.pageAppearance),
    ...Object.fromEntries(Object.entries(temporaryOverride ?? {}).filter(([, value]) => value !== undefined)),
    spread: resolveBookSpreadPolicy({
      temporaryOverride: temporaryOverride?.spread,
      perBookOverride: overrides?.spread,
      publicationSpread,
      applicationDefault: defaults.spread,
    }),
  }
}
