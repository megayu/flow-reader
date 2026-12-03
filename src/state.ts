import { useEffect } from 'react'
import { create } from 'zustand'

import { IS_SERVER } from '@/env'
import { isAppLocale, resolveSystemLocale } from '@/locales'
import { normalizeUiFontSize } from '@/styles/ui'

import {
  defaultSettings,
  type Settings,
  type TextImportRulesConfiguration,
  type TypographyConfiguration,
  type ViewMode,
} from './settings/configuration'
import { normalizeSettings } from './settings/normalize'
import { resetNativeTextImportRule, type TextImportRuleKind, updateNativeSettings } from './settings/sync'
import { getSettingsFromStorage } from './storage/client'
import type { ReadingStatus } from './storage/types'

export * from './settings/configuration'

export type SetterOrUpdater<T> = (value: T | ((prev: T) => T)) => void

export type Action = 'toc' | 'search' | 'annotation' | 'typography' | 'image'
export type LibraryAction = 'libraryFilter'

export interface WindowPaneState {
  expanded: boolean
  size?: number
}

export interface WindowUiState {
  librarySidebarOpen: boolean
  librarySidebarWidth: number
  panes: Record<string, WindowPaneState>
  readerSidebarOpen: boolean
  readerSidebarWidth: number
}

interface AppStore {
  action?: Action
  bookCacheClearing: boolean
  libraryAction?: LibraryAction
  libraryAuthorFilter: string[]
  libraryAuthorFilterExpanded: boolean
  libraryStatusFilter: ReadingStatus[]
  libraryTagFilter: string[]
  libraryTagFilterExpanded: boolean
  librarySidebarWidth?: number
  panes?: Record<string, WindowPaneState>
  readerSidebarWidth?: number
  settings: Settings
  settingsDialogOpen: boolean
  storageMigrating: boolean
  settingsReady: boolean
  textImportRuleDefaults: TextImportRulesConfiguration
  tocSearchRequest: number
  viewMode: ViewMode
  zenMode: boolean
  zenTypographyOverrides: Record<string, TypographyConfiguration>
  setAction: SetterOrUpdater<Action | undefined>
  setBookCacheClearing: SetterOrUpdater<boolean>
  setLibraryAction: SetterOrUpdater<LibraryAction | undefined>
  setLibraryAuthorFilter: SetterOrUpdater<string[]>
  setLibraryAuthorFilterExpanded: SetterOrUpdater<boolean>
  setLibraryStatusFilter: SetterOrUpdater<ReadingStatus[]>
  setLibraryTagFilter: SetterOrUpdater<string[]>
  setLibraryTagFilterExpanded: SetterOrUpdater<boolean>
  setLibrarySidebarWidth(value: number): void
  setPaneState(key: string, value: WindowPaneState | ((prev: WindowPaneState | undefined) => WindowPaneState)): void
  setReaderSidebarWidth(value: number): void
  setSettings: SetterOrUpdater<Settings>
  setSettingsDialogOpen: SetterOrUpdater<boolean>
  resetTextImportRule(kind: TextImportRuleKind): void
  setViewMode: SetterOrUpdater<ViewMode>
  setZenMode: SetterOrUpdater<boolean>
  setZenTypographyOverrides: SetterOrUpdater<Record<string, TypographyConfiguration>>
  openTocSearch(): void
}

function resolveUpdate<T>(value: T | ((prev: T) => T), prev: T) {
  return typeof value === 'function' ? (value as (prev: T) => T)(prev) : value
}

export const useAppStore = create<AppStore>((set) => ({
  action: undefined,
  bookCacheClearing: false,
  libraryAction: undefined,
  libraryAuthorFilter: [],
  libraryAuthorFilterExpanded: true,
  libraryStatusFilter: [],
  libraryTagFilter: [],
  libraryTagFilterExpanded: true,
  librarySidebarWidth: undefined,
  panes: undefined,
  readerSidebarWidth: undefined,
  settings: defaultSettings,
  settingsDialogOpen: false,
  storageMigrating: false,
  settingsReady: false,
  textImportRuleDefaults: {
    groupPatterns: [],
    chapterPatterns: [],
    filenamePatterns: [],
  },
  tocSearchRequest: 0,
  viewMode: 'library',
  zenMode: false,
  zenTypographyOverrides: {},
  setAction: (value) => set((state) => ({ action: resolveUpdate(value, state.action) })),
  openTocSearch: () =>
    set((state) => {
      const pane = state.panes?.readerToc
      return {
        action: 'toc',
        panes: pane?.expanded === false ? { ...state.panes, readerToc: { ...pane, expanded: true } } : state.panes,
        tocSearchRequest: state.tocSearchRequest + 1,
      }
    }),
  setBookCacheClearing: (value) =>
    set((state) => ({ bookCacheClearing: resolveUpdate(value, state.bookCacheClearing) })),
  setLibraryAction: (value) =>
    set((state) => ({
      libraryAction: resolveUpdate(value, state.libraryAction),
    })),
  setLibraryAuthorFilter: (value) =>
    set((state) => ({
      libraryAuthorFilter: resolveUpdate(value, state.libraryAuthorFilter),
    })),
  setLibraryAuthorFilterExpanded: (value) =>
    set((state) => ({
      libraryAuthorFilterExpanded: resolveUpdate(value, state.libraryAuthorFilterExpanded),
    })),
  setLibraryStatusFilter: (value) =>
    set((state) => ({
      libraryStatusFilter: resolveUpdate(value, state.libraryStatusFilter),
    })),
  setLibraryTagFilter: (value) =>
    set((state) => ({
      libraryTagFilter: resolveUpdate(value, state.libraryTagFilter),
    })),
  setLibraryTagFilterExpanded: (value) =>
    set((state) => ({
      libraryTagFilterExpanded: resolveUpdate(value, state.libraryTagFilterExpanded),
    })),
  setLibrarySidebarWidth: (value) => set({ librarySidebarWidth: value }),
  setPaneState: (key, value) =>
    set((state) => {
      const panes = state.panes!
      const next = typeof value === 'function' ? value(panes[key]) : value
      return { panes: { ...panes, [key]: next } }
    }),
  setReaderSidebarWidth: (value) => set({ readerSidebarWidth: value }),
  setSettings: (value) =>
    set((state) => {
      const settings = resolveUpdate(value, state.settings)
      if (settings === state.settings) return {}
      if (state.settingsReady) {
        void updateNativeSettings(settings, !state.settingsDialogOpen).catch(console.error)
      }
      return { settings }
    }),
  setSettingsDialogOpen: (value) =>
    set((state) => ({
      settingsDialogOpen: state.storageMigrating
        ? state.settingsDialogOpen
        : resolveUpdate(value, state.settingsDialogOpen),
    })),
  resetTextImportRule: (kind) =>
    set((state) => {
      if (state.settingsReady) void resetNativeTextImportRule(kind).catch(console.error)
      return {
        settings: {
          ...state.settings,
          textImportRules: {
            ...state.settings.textImportRules,
            [kind]: [...state.textImportRuleDefaults[kind]],
          },
        },
      }
    }),
  setViewMode: (value) => set((state) => ({ viewMode: resolveUpdate(value, state.viewMode) })),
  setZenMode: (value) => set((state) => ({ zenMode: resolveUpdate(value, state.zenMode) })),
  setZenTypographyOverrides: (value) =>
    set((state) => ({
      zenTypographyOverrides: resolveUpdate(value, state.zenTypographyOverrides),
    })),
}))

export function initializeWindowUiState(value: WindowUiState) {
  useAppStore.setState({
    action: value.readerSidebarOpen ? 'toc' : undefined,
    libraryAction: value.librarySidebarOpen ? 'libraryFilter' : undefined,
    librarySidebarWidth: value.librarySidebarWidth,
    panes: value.panes,
    readerSidebarWidth: value.readerSidebarWidth,
  })
}

export function snapshotWindowUiState(): WindowUiState {
  const state = useAppStore.getState()
  return {
    librarySidebarOpen: state.libraryAction !== undefined,
    librarySidebarWidth: state.librarySidebarWidth!,
    panes: state.panes!,
    readerSidebarOpen: state.action !== undefined,
    readerSidebarWidth: state.readerSidebarWidth!,
  }
}

export function useSidebarWidth(viewMode: ViewMode) {
  const width = useAppStore((state) => (viewMode === 'library' ? state.librarySidebarWidth : state.readerSidebarWidth))
  const setWidth = useAppStore((state) =>
    viewMode === 'library' ? state.setLibrarySidebarWidth : state.setReaderSidebarWidth,
  )

  return [width!, setWidth] as const
}

function makeValueSetter<Value, Setter>(getValue: (state: AppStore) => Value, getSetter: (state: AppStore) => Setter) {
  // biome-ignore lint/correctness/noComponentHookFactories: All calls are at module scope, so exported hook identities stay stable across renders.
  return function useValueSetter() {
    const value = useAppStore(getValue)
    const setter = useAppStore(getSetter)
    return [value, setter] as const
  }
}

export const useReaderActionState = makeValueSetter(
  (state) => state.action,
  (state) => state.setAction,
)

export function useSetReaderActionState() {
  return useAppStore((state) => state.setAction)
}

export const useLibraryActionState = makeValueSetter(
  (state) => state.libraryAction,
  (state) => state.setLibraryAction,
)

export const useLibraryStatusFilter = makeValueSetter(
  (state) => state.libraryStatusFilter,
  (state) => state.setLibraryStatusFilter,
)

export const useLibraryAuthorFilter = makeValueSetter(
  (state) => state.libraryAuthorFilter,
  (state) => state.setLibraryAuthorFilter,
)

export const useLibraryAuthorFilterExpanded = makeValueSetter(
  (state) => state.libraryAuthorFilterExpanded,
  (state) => state.setLibraryAuthorFilterExpanded,
)

export const useLibraryTagFilter = makeValueSetter(
  (state) => state.libraryTagFilter,
  (state) => state.setLibraryTagFilter,
)

export const useLibraryTagFilterExpanded = makeValueSetter(
  (state) => state.libraryTagFilterExpanded,
  (state) => state.setLibraryTagFilterExpanded,
)

export const useSettingsDialogOpen = makeValueSetter(
  (state) => state.settingsDialogOpen,
  (state) => state.setSettingsDialogOpen,
)

export function useBookCacheClearing() {
  return useAppStore((state) => state.bookCacheClearing)
}

export function useSetBookCacheClearing() {
  return useAppStore((state) => state.setBookCacheClearing)
}

export function waitForBookCacheClearing() {
  if (!useAppStore.getState().bookCacheClearing) return Promise.resolve()

  return new Promise<void>((resolve) => {
    const unlisten = useAppStore.subscribe((state) => {
      if (state.bookCacheClearing) return
      unlisten()
      resolve()
    })
    if (!useAppStore.getState().bookCacheClearing) {
      unlisten()
      resolve()
    }
  })
}

export function useSetSettingsDialogOpen() {
  return useAppStore((state) => state.setSettingsDialogOpen)
}

export function useUiFontSizeValue() {
  return useAppStore((state) => normalizeUiFontSize(state.settings.ui?.fontSize))
}

export const useViewMode = makeValueSetter(
  (state) => state.viewMode,
  (state) => state.setViewMode,
)

export function useViewModeValue() {
  return useAppStore((state) => state.viewMode)
}

export function useSetViewMode() {
  return useAppStore((state) => state.setViewMode)
}

export const useZenMode = makeValueSetter(
  (state) => state.zenMode,
  (state) => state.setZenMode,
)

export function useZenModeValue() {
  return useAppStore((state) => state.zenMode)
}

export function useSetZenMode() {
  return useAppStore((state) => state.setZenMode)
}

export function useSetZenTypographyOverrides() {
  return useAppStore((state) => state.setZenTypographyOverrides)
}

let settingsLoadPromise: Promise<void> | undefined

export function loadSettings() {
  if (settingsLoadPromise) return settingsLoadPromise

  settingsLoadPromise = getSettingsFromStorage().then((bootstrap) => {
    useAppStore.setState({
      settings: normalizeSettings(initializeSettingsLocale(bootstrap.settings)),
      settingsReady: true,
      textImportRuleDefaults: bootstrap.textImportRuleDefaults,
    })
  })
  void settingsLoadPromise.catch((error) => {
    settingsLoadPromise = undefined
    console.error(error)
  })

  return settingsLoadPromise
}

function initializeSettingsLocale(value: Partial<Settings>): Partial<Settings> {
  if (isAppLocale(value?.locale)) return value

  const languages =
    typeof navigator === 'undefined'
      ? []
      : [navigator.language, ...(Array.isArray(navigator.languages) ? navigator.languages : [])]

  return {
    ...value,
    locale: resolveSystemLocale(languages),
  }
}

export function useSettings() {
  const settings = useAppStore((state) => state.settings)
  const setSettings = useAppStore((state) => state.setSettings)

  useEffect(() => {
    if (IS_SERVER) return
    void loadSettings()
  }, [])

  return [settings, setSettings] as const
}

export function useSettingsLocale() {
  const locale = useAppStore((state) => state.settings.locale)
  const setSettings = useAppStore((state) => state.setSettings)

  useEffect(() => {
    if (IS_SERVER) return
    void loadSettings()
  }, [])

  return [locale, setSettings] as const
}

export function useSettingsReady() {
  const ready = useAppStore((state) => state.settingsReady)

  useEffect(() => {
    if (IS_SERVER || ready) return
    // Startup waits for settings before it can show the library or restore a tab.
    void loadSettings().catch(() => {
      void loadSettings()
    })
  }, [ready])

  return ready
}

export function getTypographyDefaults({ typography, spread, textAlign } = useAppStore.getState().settings) {
  return { ...typography, spread, textAlign }
}

export function useTextImportRuleDefaults() {
  return useAppStore((state) => state.textImportRuleDefaults)
}

export function useResetTextImportRule() {
  return useAppStore((state) => state.resetTextImportRule)
}

export function useShowLibraryInTocValue() {
  return useAppStore((state) => state.settings.showLibraryInToc === true)
}

export function isRecentReadingEnabled() {
  return useAppStore.getState().settings.showRecentBooks === true
}
