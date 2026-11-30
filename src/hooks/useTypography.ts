import { useMemo } from 'react'
import { useSnapshot } from 'valtio'

import type { BookTab } from '../models/reader'
import { resolveBookTypography } from '../reader/configuration'
import { useAppStore } from '../state'

export function useTypography(tab: BookTab) {
  const { book, typographyConfiguration, typographyDefaults: defaults } = useSnapshot(tab)
  const hideEndnotes = useAppStore((state) => state.settings.hideEndnotes)
  const zenTypography = useAppStore((state) => state.zenTypographyOverrides[tab.id])

  return useMemo(
    () => ({
      ...resolveBookTypography(typographyConfiguration, defaults, book.metadata.spread, zenTypography),
      hideEndnotes,
    }),
    [book.metadata.spread, defaults, hideEndnotes, typographyConfiguration, zenTypography],
  )
}
