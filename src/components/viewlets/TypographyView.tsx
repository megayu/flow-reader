import { BookOpenIcon, CopyIcon, MinusIcon, PlusIcon, Settings2Icon, XIcon } from 'lucide-react'
import { type ComponentProps, type ReactNode, useEffect, useId, useMemo, useRef } from 'react'
import { shallow } from 'zustand/shallow'

import { RenditionSpread } from '@flow/epub-engine/rendition'
import { useTranslation } from '@/hooks/useTranslation'
import { reader, useReaderSnapshot } from '@/models/reader'
import {
  type BookTypographyOverrides,
  resolveBookTypography,
  resolveTypographyValue,
  type TypographyConfiguration,
} from '@/reader/configuration'
import { resolveBookSpreadPolicy } from '@/reader/spreadPolicy'
import { cssString, loadSystemFontCatalog, type SystemFont, useFontSelection } from '@/reader/systemFonts'
import type { Settings } from '@/settings/configuration'
import { SettingsItem } from '@/settings/SettingsItem'
import { getTypographyDefaults, type SetterOrUpdater, useAppStore } from '@/state'
import { clamp } from '@/utils'

import { getBodyTextIndentBaseline, getBodyTypographyBaseline } from '../../bodyText'
import { AppTooltip } from '../AppTooltip'
import { PaneView, type PaneViewProps } from '../base/PaneView'
import { IconButton } from '../IconButton'
import { Button } from '../ui/button'
import { Combobox } from '../ui/combobox'
import { Input } from '../ui/input'
import { useNotifications } from '../ui/notificationContext'
import { SegmentedControl, SegmentedControlItem } from '../ui/segmented-control'

const ZOOM_MAX = 2
const LINE_HEIGHT_MAX = 3
const TEXT_INDENT_MAX = 4
const typographySources = [
  { source: 'global', override: undefined, Icon: Settings2Icon },
  { source: 'original', override: null, Icon: BookOpenIcon },
] as const
type TypographySource = (typeof typographySources)[number]['source']

const optionalTypographyLabels = {
  zoom: 'typography.zoom',
  fontFamily: 'typography.primary_font',
  secondaryFontFamily: 'typography.secondary_font',
  fontSize: 'typography.font_size',
  fontWeight: 'typography.font_weight',
  lineHeight: 'typography.line_height',
  textIndent: 'typography.text_indent',
} as const

const originalTypography = {
  zoom: null,
  fontFamily: null,
  secondaryFontFamily: null,
  fontSize: null,
  fontWeight: null,
  lineHeight: null,
  textIndent: null,
} satisfies BookTypographyOverrides

const typographyNotificationKey = (bookId: string) => `typography:${bookId}`

const pendingFontPreviews = new Set<HTMLSpanElement>()
let fontPreviewObserver: IntersectionObserver | undefined
let fontPreviewFrame = 0

function drawFontPreview() {
  const element = pendingFontPreviews.values().next().value
  if (element) {
    pendingFontPreviews.delete(element)
    fontPreviewObserver?.unobserve(element)
    element.style.fontFamily = element.dataset.fontPreview ?? ''
  }
  fontPreviewFrame = pendingFontPreviews.size ? requestAnimationFrame(drawFontPreview) : 0
}

function observeFontPreview(element: HTMLSpanElement | null) {
  if (!element) return
  if (typeof IntersectionObserver === 'undefined') {
    element.style.fontFamily = element.dataset.fontPreview ?? ''
    return
  }
  fontPreviewObserver ??= new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      if (!(target instanceof HTMLSpanElement)) continue
      if (isIntersecting && target.isConnected) pendingFontPreviews.add(target)
      else pendingFontPreviews.delete(target)
    }
    // A local font lookup can stall layout. Allow the list to paint between previews.
    if (!fontPreviewFrame && pendingFontPreviews.size) fontPreviewFrame = requestAnimationFrame(drawFontPreview)
  })
  const observer = fontPreviewObserver
  observer.observe(element)
  return () => {
    observer.unobserve(element)
    pendingFontPreviews.delete(element)
  }
}

export const TypographyView: React.FC<PaneViewProps> = (props) => {
  const active = props.active ?? true

  return <PaneView {...props}>{active && <TypographyPane />}</PaneView>
}

const TypographyPane: React.FC = () => {
  const { focusedBookTab } = useReaderSnapshot()
  const { dismiss, notify } = useNotifications()
  const t = useTranslation()
  const bookTypography = focusedBookTab?.book.configuration?.typography
  const isScrolledDocument = focusedBookTab?.isScrolledDocument ?? false
  const defaults = focusedBookTab?.typographyDefaults ?? {}
  const inheritedSpread = resolveBookSpreadPolicy({
    publicationSpread: focusedBookTab?.book.metadata.spread,
    applicationDefault: defaults.spread,
  })

  const setTypography: SetTypography = (key, value, source) => {
    const tab = reader.focusedBookTab
    if (!tab) return
    const currentDefault = tab.typographyDefaults[key]
    const nextDefault = source === 'global' ? getTypographyDefaults()[key] : currentDefault
    const followsDefault =
      value !== null && value !== undefined && Object.hasOwn(optionalTypographyLabels, key) && value === currentDefault
    const override = followsDefault ? undefined : value
    const before = tab.book.configuration?.typography
    const defaultChanged = nextDefault !== currentDefault
    const overrideChanged = before?.[key] !== override
    if (!defaultChanged && !overrideChanged) return

    dismiss(typographyNotificationKey(tab.book.id))
    if (defaultChanged) tab.typographyDefaults = { ...tab.typographyDefaults, [key]: nextDefault }
    if (!overrideChanged) return
    const typography = { ...before }
    if (override === undefined) delete typography[key]
    else typography[key] = override
    tab.updateConfiguration({ ...tab.book.configuration, typography })
  }

  const applyAll = (source: TypographySource) => {
    const tab = reader.focusedBookTab
    if (!tab) return
    const before = tab.book.configuration?.typography
    const beforeDefaults = tab.typographyDefaults
    const nextDefaults = source === 'global' ? getTypographyDefaults() : beforeDefaults
    const typography = source === 'global' ? undefined : { ...before, ...originalTypography }
    const defaultsChanged = !shallow(beforeDefaults, nextDefaults)
    const overridesChanged = !shallow(before ?? {}, typography ?? {})
    if (!defaultsChanged && !overridesChanged) return

    const zenTypography = useAppStore.getState().zenTypographyOverrides[tab.id]
    const effectiveTypography = (overrides: BookTypographyOverrides | undefined, defaults: TypographyConfiguration) => {
      const resolved = resolveBookTypography(overrides, defaults, tab.book.metadata.spread, zenTypography)
      return {
        ...resolved,
        textAlign: resolved.textAlign ?? 'default',
        zoom: resolved.zoom ?? 1,
        spread: tab.isScrolledDocument ? RenditionSpread.None : resolved.spread,
      }
    }
    const changed = !shallow(effectiveTypography(before, beforeDefaults), effectiveTypography(typography, nextDefaults))

    if (defaultsChanged) tab.typographyDefaults = nextDefaults
    if (overridesChanged) tab.updateConfiguration({ ...tab.book.configuration, typography })
    const notificationKey = typographyNotificationKey(tab.book.id)
    if (!changed) {
      dismiss(notificationKey)
      return
    }

    const applied = tab.book.configuration?.typography
    const appliedDefaults = tab.typographyDefaults
    notify({
      type: 'success',
      replaceKey: notificationKey,
      title: t(`typography.${source}_tooltip`),
      action: {
        label: t('typography.undo'),
        onClick: () => {
          if (
            tab.book.configuration?.typography !== applied ||
            tab.typographyDefaults !== appliedDefaults ||
            !reader.tabs.includes(tab)
          )
            return
          tab.typographyDefaults = beforeDefaults
          if (applied !== before) tab.updateConfiguration({ ...tab.book.configuration, typography: before })
        },
      },
    })
  }

  return (
    <div className="text-muted-foreground flex min-h-0 flex-1 flex-col text-base">
      <div className="scroll min-h-0 flex-1">
        <div className="flex flex-col gap-3 pt-2 pr-0 pb-4 pl-2.5" key={focusedBookTab?.id}>
          <TypographyFields
            bookTypography={bookTypography}
            defaults={defaults}
            inheritedSpread={inheritedSpread}
            isScrolledDocument={isScrolledDocument}
            setTypography={setTypography}
          />
        </div>
      </div>
      <fieldset className="m-0 flex min-w-0 shrink-0 gap-1 border-t border-(--flow-border) py-2 pr-1 pl-2.5">
        <legend className="sr-only">{t('typography.title')}</legend>
        {typographySources.map(({ source }) => (
          <AppTooltip key={source} label={t(`typography.${source}_tooltip`)}>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-w-0 flex-auto px-0.5 text-sm"
              disabled={!focusedBookTab}
              onClick={() => applyAll(source)}
            >
              <span className="truncate">{t(`typography.${source}`)}</span>
            </Button>
          </AppTooltip>
        ))}
      </fieldset>
    </div>
  )
}

type SetTypography = <Key extends keyof TypographyConfiguration>(
  key: Key,
  value: BookTypographyOverrides[Key],
  source?: TypographySource,
) => void

export function TypographySettings({
  settings,
  setSettings,
}: {
  settings: Settings
  setSettings: SetterOrUpdater<Settings>
}) {
  const setTypography: SetTypography = (key, value) => {
    if (value === null) return
    setSettings((previous) => {
      if (key === 'spread' || key === 'textAlign') return { ...previous, [key]: value }
      return { ...previous, typography: { ...previous.typography, [key]: value } }
    })
  }
  const defaults = getTypographyDefaults(settings)
  defaults.spread = resolveBookSpreadPolicy({ applicationDefault: defaults.spread })
  defaults.textAlign ??= 'default'
  return (
    <div data-flow-settings-panel className="m-0 space-y-5">
      <TypographyFields defaults={defaults} isGlobal setTypography={setTypography} />
    </div>
  )
}

interface TypographyFieldsProps {
  bookTypography?: BookTypographyOverrides
  defaults: TypographyConfiguration
  inheritedSpread?: RenditionSpread
  isGlobal?: boolean
  isScrolledDocument?: boolean
  setTypography: SetTypography
}

function TypographyFields({
  bookTypography = {},
  defaults,
  inheritedSpread,
  isGlobal = false,
  isScrolledDocument = false,
  setTypography,
}: TypographyFieldsProps) {
  const t = useTranslation()
  const fontFamily = resolveTypographyValue(bookTypography.fontFamily, defaults.fontFamily)
  const secondaryFontFamily = resolveTypographyValue(bookTypography.secondaryFontFamily, defaults.secondaryFontFamily)
  const {
    fonts: localFonts,
    primary,
    secondary,
    primaryMissing,
    secondaryMissing,
  } = useFontSelection(fontFamily, secondaryFontFamily)
  const fontPreviewCss = useMemo(() => localFonts?.map((font) => font.css).join('\n'), [localFonts])
  const selected = isGlobal ? defaults : bookTypography
  const clearValue = isGlobal ? undefined : null
  const getCurrentBodyBaseline = () => {
    const tab = isGlobal ? undefined : reader.focusedBookTab
    return getBodyTypographyBaseline(tab?.view?.contents)
  }
  const setOptionalTypography = <Key extends keyof typeof originalTypography>(
    key: Key,
    value: TypographyConfiguration[Key] | undefined,
  ) => setTypography(key, value ?? clearValue)

  const optionalFieldProps = (key: keyof typeof optionalTypographyLabels) => {
    const label = optionalTypographyLabels[key]
    const name = t(label)
    const actions = !isGlobal && (
      <div className="flex shrink-0 gap-0.5">
        {typographySources.map(({ source, override, Icon }) => (
          <IconButton
            key={source}
            type="button"
            title={t(`typography.${source}_tooltip`)}
            aria-label={t(`typography.${source}_field`, name)}
            aria-pressed={bookTypography[key] === override}
            className="size-6 text-muted-foreground aria-pressed:bg-(--flow-bg-control-active) aria-pressed:text-(--flow-text)"
            size={14}
            Icon={Icon}
            onClick={() => setTypography(key, override, source)}
          />
        ))}
      </div>
    )
    return { name, description: t(`${label}.description`), isGlobal, actions }
  }
  const numberProps = (key: Exclude<keyof typeof optionalTypographyLabels, 'fontFamily' | 'secondaryFontFamily'>) => ({
    ...optionalFieldProps(key),
    value: parseFloatOrNumber(resolveTypographyValue(bookTypography[key], defaults[key])),
    onChange: (value?: number) => {
      const setting = key === 'fontSize' && value !== undefined ? `${value}px` : value
      setOptionalTypography(key, setting)
    },
  })

  return (
    <>
      {fontPreviewCss && <style>{fontPreviewCss}</style>}
      <SegmentedField
        isGlobal={isGlobal}
        disabled={isScrolledDocument}
        options={[
          {
            label: t('typography.page_view.single_page'),
            value: RenditionSpread.None,
          },
          {
            label: t('typography.page_view.double_page'),
            value: RenditionSpread.Auto,
          },
        ]}
        name={t('typography.page_view')}
        description={t('typography.page_view.description')}
        value={isScrolledDocument ? undefined : selected.spread}
        inheritedValue={isScrolledDocument ? RenditionSpread.None : inheritedSpread}
        unsetOnSelected={!isGlobal}
        onChange={(value) => {
          setTypography('spread', value)
        }}
      />
      <SegmentedField
        isGlobal={isGlobal}
        options={[
          { label: t('typography.background_images.show'), value: 'show' },
          { label: t('typography.background_images.hide'), value: 'hide' },
        ]}
        name={t('typography.background_images')}
        description={t('typography.background_images.description')}
        value={isGlobal ? (selected.backgroundImages ?? 'show') : (selected.backgroundImages ?? undefined)}
        inheritedValue={defaults.backgroundImages ?? 'show'}
        unsetOnSelected={!isGlobal}
        onChange={(value) => setTypography('backgroundImages', value)}
      />
      <SegmentedField
        isGlobal={isGlobal}
        options={[
          { label: t('typography.text_align.default'), value: 'default' },
          { label: t('typography.text_align.justify'), value: 'justify' },
        ]}
        name={t('typography.text_align')}
        description={t('typography.text_align.description')}
        value={selected.textAlign ?? undefined}
        inheritedValue={resolveTypographyValue(bookTypography.textAlign, defaults.textAlign) ?? 'default'}
        unsetOnSelected={!isGlobal}
        onChange={(value) => {
          setTypography('textAlign', value)
        }}
      />
      <SegmentedField
        isGlobal={isGlobal}
        options={[
          { label: t('typography.page_appearance.cards'), value: 'cards' },
          { label: t('typography.page_appearance.book'), value: 'book' },
          { label: t('typography.page_appearance.divider'), value: 'divider' },
        ]}
        unsetOnSelected
        name={t('typography.page_appearance')}
        description={t('typography.page_appearance.description')}
        value={selected.pageAppearance ?? undefined}
        inheritedValue={resolveTypographyValue(bookTypography.pageAppearance, defaults.pageAppearance)}
        onChange={(value) => {
          setTypography('pageAppearance', value)
        }}
      />
      <NumberField {...numberProps('zoom')} min={1} max={ZOOM_MAX} step={0.1} baseValue={() => 1} />
      <FontField
        {...optionalFieldProps('fontFamily')}
        value={primary?.key ?? fontFamily ?? ''}
        missing={primaryMissing}
        fonts={localFonts}
        onChange={(value) => {
          setOptionalTypography('fontFamily', value || undefined)
        }}
      />
      <FontField
        {...optionalFieldProps('secondaryFontFamily')}
        value={secondary?.key ?? secondaryFontFamily ?? ''}
        missing={secondaryMissing}
        inputAction={{
          Icon: CopyIcon,
          label: t('typography.copy_primary_font'),
          disabled: !fontFamily || fontFamily === secondaryFontFamily,
          onClick: () => setOptionalTypography('secondaryFontFamily', fontFamily),
        }}
        fonts={localFonts}
        onChange={(value) => {
          setOptionalTypography('secondaryFontFamily', value || undefined)
        }}
      />
      <NumberField {...numberProps('fontSize')} min={14} max={28} baseValue={() => getCurrentBodyBaseline().fontSize} />
      <NumberField
        {...numberProps('fontWeight')}
        min={100}
        max={900}
        step={100}
        baseValue={() => getCurrentBodyBaseline().fontWeight}
      />
      <NumberField
        {...numberProps('lineHeight')}
        min={1}
        max={LINE_HEIGHT_MAX}
        step={0.1}
        baseValue={() => getCurrentBodyBaseline().lineHeight}
      />
      <NumberField
        {...numberProps('textIndent')}
        min={0}
        max={TEXT_INDENT_MAX}
        step={0.5}
        baseValue={() => {
          const tab = isGlobal ? undefined : reader.focusedBookTab
          return getBodyTextIndentBaseline(tab?.view?.contents, tab?.bodyTextCache)
        }}
      />
    </>
  )
}

interface SegmentedFieldOption<T extends string> {
  label: string
  value: T
}

interface SegmentedFieldProps<T extends string> extends FieldFrameProps {
  disabled?: boolean
  value?: T
  inheritedValue?: T
  unsetOnSelected?: boolean
  options: SegmentedFieldOption<T>[]
  onChange: (value?: T) => void
}

function SegmentedField<T extends string>({
  name,
  description,
  isGlobal,
  disabled,
  value,
  inheritedValue,
  unsetOnSelected = false,
  options,
  onChange,
}: SegmentedFieldProps<T>) {
  return (
    <FieldFrame name={name} description={description} isGlobal={isGlobal}>
      <SegmentedControl role="group" aria-label={name} className={isGlobal ? undefined : 'flex w-full bg-background'}>
        {options.map((option) => {
          const selected = option.value === value
          const inherited = !isGlobal && value === undefined && option.value === inheritedValue

          return (
            <SegmentedControlItem
              key={option.value}
              disabled={disabled}
              selected={selected}
              inherited={inherited}
              className={isGlobal ? 'px-5' : 'flex-1 px-2 leading-none'}
              onClick={() => {
                if (!selected) onChange(option.value)
                else if (unsetOnSelected) onChange(undefined)
              }}
            >
              {option.label}
            </SegmentedControlItem>
          )
        })}
      </SegmentedControl>
    </FieldFrame>
  )
}

interface FieldFrameProps {
  name: string
  isGlobal?: boolean
  description?: string
  actions?: ReactNode
}

function FieldFrame({
  name,
  description,
  actions,
  isGlobal,
  controlWidth,
  children,
}: FieldFrameProps & { controlWidth?: 'field'; children: ReactNode }) {
  if (isGlobal) {
    return (
      <SettingsItem title={name} description={description} controlWidth={controlWidth}>
        {children}
      </SettingsItem>
    )
  }
  return (
    <div className="flex flex-col">
      <div className="text-muted-foreground mb-1 flex min-h-6 items-center justify-between gap-1 text-base font-medium">
        <span className="min-w-0">{name}</span>
        {actions}
      </div>
      {children}
    </div>
  )
}

interface FontFieldProps extends FieldFrameProps {
  inputAction?: ComponentProps<typeof Combobox>['inputAction']
  value: string
  missing: boolean
  fonts?: SystemFont[]
  onChange: (value: string) => void
}

const FontField: React.FC<FontFieldProps> = ({
  inputAction,
  missing,
  name,
  description,
  value,
  fonts,
  onChange,
  isGlobal,
  actions,
}) => {
  const t = useTranslation()
  const id = useId()
  return (
    <FieldFrame name={name} description={description} isGlobal={isGlobal} actions={actions} controlWidth="field">
      <Combobox
        id={id}
        name={name}
        value={value}
        options={fonts ?? []}
        missing={missing}
        placeholder={t(isGlobal ? 'typography.unset' : 'typography.default_value')}
        clearLabel={t('action.clear')}
        inputAction={inputAction}
        emptyContent={t('typography.no_matching_fonts')}
        side="right"
        align="start"
        sideOffset={8}
        collisionPadding={8}
        onLoadOptions={loadSystemFontCatalog}
        onValueChange={onChange}
        renderOption={(option) => (
          <span
            className="font-normal not-italic"
            data-font-preview={cssString(option.family)}
            ref={observeFontPreview}
          >
            {option.name}
          </span>
        )}
      />
    </FieldFrame>
  )
}

interface NumberFieldProps extends FieldFrameProps {
  min: number
  max: number
  step?: number
  value?: number
  baseValue?: () => number | undefined
  onChange: (v?: number) => void
}
const NumberField: React.FC<NumberFieldProps> = ({
  name,
  description,
  isGlobal,
  actions,
  value,
  baseValue,
  onChange,
  min,
  max,
  step: increment = 1,
}) => {
  const ref = useRef<HTMLInputElement>(null)
  const t = useTranslation()
  const canStep = (direction: -1 | 1, current?: number) =>
    current === undefined || (direction < 0 ? current > min : current < max)

  useEffect(() => {
    if (!ref.current) return
    ref.current.value = value === undefined ? '' : String(value)
  }, [value])

  const step = (direction: -1 | 1) => {
    const input = ref.current
    if (!input) return
    const empty = input.value === ''
    const currentValue = empty ? baseValue?.() : input.valueAsNumber
    if (!canStep(direction, currentValue)) return
    if (empty && currentValue !== undefined) input.value = String(currentValue)

    direction < 0 ? input.stepDown() : input.stepUp()
    const nextValue = input.valueAsNumber
    if (Number.isFinite(nextValue)) onChange(nextValue)
  }

  return (
    <FieldFrame name={name} description={description} isGlobal={isGlobal} actions={actions} controlWidth="field">
      <Input
        ref={ref}
        type="number"
        name={name}
        aria-label={name}
        placeholder={t(isGlobal ? 'typography.unset' : 'typography.default_value')}
        defaultValue={value}
        min={min}
        max={max}
        step={increment}
        onBlur={(e) => {
          if (e.target.value === (value === undefined ? '' : String(value))) return
          const normalized = normalizeNumberFieldValue(e.target.valueAsNumber, min, max, increment)
          e.target.value = normalized === undefined ? '' : String(normalized)
          if (normalized !== value) onChange(normalized)
        }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
          event.preventDefault()
          step(event.key === 'ArrowUp' ? 1 : -1)
        }}
        after={
          <>
            <IconButton
              className="text-muted-foreground"
              disabled={!canStep(-1, value)}
              title={t('action.step_down')}
              Icon={MinusIcon}
              onClick={() => step(-1)}
            />
            <IconButton
              className="text-muted-foreground"
              disabled={!canStep(1, value)}
              title={t('action.step_up')}
              Icon={PlusIcon}
              onClick={() => step(1)}
            />
            <IconButton
              aria-hidden={value === undefined}
              className="text-muted-foreground"
              disabled={value === undefined}
              title={t('action.clear')}
              Icon={XIcon}
              onClick={() => {
                if (ref.current) ref.current.value = ''
                onChange(undefined)
              }}
            />
          </>
        }
      />
    </FieldFrame>
  )
}

function parseFloatOrNumber(value: string | number | undefined) {
  if (typeof value === 'string') {
    const number = Number.parseFloat(value)
    return Number.isFinite(number) ? number : undefined
  }
  return value
}

function normalizeNumberFieldValue(value: number, min: number, max: number, step: number) {
  if (!Number.isFinite(value)) return undefined
  const stepped = min + Math.round((clamp(value, min, max) - min) / step) * step
  return clamp(Number(stepped.toFixed(12)), min, max)
}
