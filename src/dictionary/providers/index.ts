import type { DictionarySettingsConfiguration } from '../../settings/configuration'
import type { DictionaryProvider } from '../coordinator'
import type { LocalDictionaryRecord } from '../native'
import {
  localDictionarySourceId,
  merriamWebsterSourceId,
  reconcileDictionarySourceOrder,
  zdicSourceId,
} from '../sourceOrder'

import { createMdictProvider } from './mdict'
import { createMerriamWebsterProvider } from './merriamWebster'
import { createStarDictProvider } from './stardict'
import { zdicProvider } from './zdic'

export function createDictionaryProviders(
  settings: DictionarySettingsConfiguration | undefined,
  localDictionaries: LocalDictionaryRecord[],
) {
  const merriamWebster = settings?.merriamWebster
  const apiKey = merriamWebster?.enabled ? merriamWebster.apiKey.trim() : ''
  const sourceOrder = reconcileDictionarySourceOrder(
    settings?.sourceOrder,
    localDictionaries.map((dictionary) => dictionary.id),
  )
  const providers = new Map<string, DictionaryProvider>()
  if (settings?.zdic?.enabled) providers.set(zdicSourceId, zdicProvider)
  if (apiKey) providers.set(merriamWebsterSourceId, createMerriamWebsterProvider(apiKey))
  for (const dictionary of localDictionaries) {
    providers.set(
      localDictionarySourceId(dictionary.id),
      dictionary.format === 'mdict' ? createMdictProvider(dictionary) : createStarDictProvider(dictionary),
    )
  }
  return sourceOrder.flatMap((id) => providers.get(id) ?? [])
}
