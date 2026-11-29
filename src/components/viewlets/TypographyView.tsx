import { CopyIcon, MinusIcon, PlusIcon, XIcon } from 'lucide-react'
import { type ComponentProps, useCallback, useEffect, useMemo, useRef } from 'react'

import { RenditionSpread } from '@flow/epub-engine/rendition'
import { useTranslation } from '@/hooks/useTranslation'
import { reader, useReaderSnapshot } from '@/models/reader'
import { resolveBookSpreadPolicy } from '@/reader/spreadPolicy'
import {
  cssString,
  fontFaceCss,
  loadSystemFontCatalog,
  renderFamily,
  type SystemFont,
  useFontSelection,
} from '@/reader/systemFonts'
import { type PageAppearance, type TypographyConfiguration, useSettings } from '@/state'

import { getBodyTypographyBaseline } from '../../styles'
import { PaneView, type PaneViewProps } from '../base/PaneView'
import { IconButton } from '../IconButton'
import { Combobox } from '../ui/combobox'
import { InputGroup, InputGroupActions, InputGroupInput } from '../ui/input-group'
import { SegmentedControl, SegmentedControlItem } from '../ui/segmented-control'

type TextAlignOption = NonNullable<TypographyConfiguration['textAlign']>

const ZOOM_MAX = 2
const LINE_HEIGHT_MAX = 3
const TEXT_INDENT_MAX = 4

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
  const [settings] = useSettings()
  const t = useTranslation()

  const bookTypography = focusedBookTab?.book.configuration?.typography
  const typography = bookTypography ?? {}
  const isScrolledDocument = focusedBookTab?.isScrolledDocument ?? false

  const { fontFamily, secondaryFontFamily, fontSize, fontWeight, lineHeight, textIndent, zoom } = typography
  const { fonts: localFonts, primary, secondary } = useFontSelection(fontFamily, secondaryFontFamily)
  const primaryName = primary?.name ?? fontFamily ?? ''
  const secondaryName = secondary?.name ?? secondaryFontFamily ?? ''
  const fontPreviewCss = useMemo(() => localFonts?.map(fontFaceCss).join('\n'), [localFonts])
  const globalSpread = settings.spread ?? RenditionSpread.Auto
  const inheritedSpread = resolveBookSpreadPolicy({
    publicationSpread: focusedBookTab?.book.metadata.spread,
    applicationDefault: globalSpread,
  })
  const globalTextAlign: TextAlignOption = settings.textAlign ?? 'default'

  const setTypography = useCallback(<K extends keyof TypographyConfiguration>(k: K, v: TypographyConfiguration[K]) => {
    const tab = reader.focusedBookTab
    if (!tab) return

    const typography = {
      ...tab.book.configuration?.typography,
    }

    if (v === undefined) {
      delete typography[k]
    } else {
      typography[k] = v
    }

    tab.updateConfiguration({
      ...tab.book.configuration,
      typography,
    })
  }, [])

  const getCurrentBodyBaseline = useCallback(() => {
    const tab = reader.focusedBookTab
    return getBodyTypographyBaseline(tab?.view?.contents, tab?.bodyTextCache)
  }, [])

  return (
    <div className="text-muted-foreground flex min-h-0 flex-1 flex-col text-base">
      {fontPreviewCss && <style>{fontPreviewCss}</style>}
      <div className="scroll min-h-0 flex-1">
        <div className="flex flex-col gap-3 pt-2 pr-0 pb-4 pl-2.5" key={focusedBookTab?.id}>
          <fieldset className="m-0 min-w-0 border-0 p-0" disabled={isScrolledDocument}>
            <SegmentedField<RenditionSpread>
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
              value={isScrolledDocument ? RenditionSpread.None : bookTypography?.spread}
              inheritedValue={inheritedSpread}
              unsetOnSelected
              onChange={(value) => {
                setTypography('spread', value)
              }}
            />
          </fieldset>
          <SegmentedField<TextAlignOption>
            options={[
              { label: t('typography.text_align.default'), value: 'default' },
              { label: t('typography.text_align.justify'), value: 'justify' },
            ]}
            name={t('typography.text_align')}
            value={bookTypography?.textAlign}
            inheritedValue={globalTextAlign}
            unsetOnSelected
            onChange={(value) => {
              setTypography('textAlign', value)
            }}
          />
          <SegmentedField<PageAppearance>
            options={[
              { label: t('typography.page_appearance.cards'), value: 'cards' },
              { label: t('typography.page_appearance.book'), value: 'book' },
              { label: t('typography.page_appearance.divider'), value: 'divider' },
            ]}
            unsetOnSelected
            name={t('typography.page_appearance')}
            value={bookTypography?.pageAppearance}
            onChange={(value) => {
              setTypography('pageAppearance', value)
            }}
          />
          <NumberField
            name={t('typography.zoom')}
            min={1}
            max={ZOOM_MAX}
            step={0.1}
            value={zoom}
            baseValue={() => 1}
            onChange={(v) => {
              setTypography('zoom', v || undefined)
            }}
          />
          <FontField
            name={t('typography.primary_font')}
            tooltip={t('typography.primary_font.tooltip')}
            value={primaryName}
            fonts={localFonts}
            loadOptions={loadSystemFontCatalog}
            onChange={(value) => {
              setTypography('fontFamily', value || undefined)
            }}
          />
          <FontField
            name={t('typography.secondary_font')}
            tooltip={t('typography.secondary_font.tooltip')}
            value={secondaryName}
            copyValue={primary?.name ?? ''}
            fonts={localFonts}
            loadOptions={loadSystemFontCatalog}
            onChange={(value) => {
              setTypography('secondaryFontFamily', value || undefined)
            }}
          />
          <NumberField
            name={t('typography.font_size')}
            min={14}
            max={28}
            value={fontSize ? parseInt(fontSize, 10) : undefined}
            baseValue={() => getCurrentBodyBaseline().fontSize}
            onChange={(v) => {
              setTypography('fontSize', v ? `${v}px` : undefined)
            }}
          />
          <NumberField
            name={t('typography.font_weight')}
            min={100}
            max={900}
            step={100}
            value={fontWeight}
            baseValue={() => getCurrentBodyBaseline().fontWeight}
            onChange={(v) => {
              setTypography('fontWeight', v || undefined)
            }}
          />
          <NumberField
            name={t('typography.line_height')}
            min={1}
            max={LINE_HEIGHT_MAX}
            step={0.1}
            value={lineHeight}
            baseValue={() => getCurrentBodyBaseline().lineHeight}
            onChange={(v) => {
              setTypography('lineHeight', v || undefined)
            }}
          />
          <NumberField
            name={t('typography.text_indent')}
            min={0}
            max={TEXT_INDENT_MAX}
            step={0.5}
            value={textIndent}
            onChange={(v) => {
              setTypography('textIndent', v)
            }}
          />
        </div>
      </div>
    </div>
  )
}

interface SegmentedFieldOption<T extends string> {
  label: string
  value: T
}

interface SegmentedFieldProps<T extends string> {
  name: string
  value?: T
  inheritedValue?: T
  unsetOnSelected?: boolean
  options: SegmentedFieldOption<T>[]
  onChange: (value?: T) => void
}

function SegmentedField<T extends string>({
  name,
  value,
  inheritedValue,
  unsetOnSelected = false,
  options,
  onChange,
}: SegmentedFieldProps<T>) {
  return (
    <div className="flex flex-col">
      <FieldLabel name={name} />
      <SegmentedControl className="flex w-full bg-background">
        {options.map((option) => {
          const selected = option.value === value
          const inherited = value === undefined && option.value === inheritedValue

          return (
            <SegmentedControlItem
              key={option.value ?? 'default'}
              selected={selected}
              inherited={inherited}
              className="flex-1 px-2 leading-none"
              onClick={() => onChange(selected && unsetOnSelected ? undefined : option.value)}
            >
              {option.label}
            </SegmentedControlItem>
          )
        })}
      </SegmentedControl>
    </div>
  )
}

const FieldLabel: React.FC<{ name: string; tooltip?: string }> = ({ name, tooltip }) => {
  return (
    <div title={tooltip} className="text-muted-foreground mb-1 cursor-default text-base font-medium">
      {name}
    </div>
  )
}

interface FontFieldProps {
  copyValue?: string
  name: string
  tooltip: string
  value: string
  fonts?: SystemFont[]
  loadOptions: () => Promise<void>
  onChange: (value: string) => void
}

const FontField: React.FC<FontFieldProps> = ({ copyValue, name, tooltip, value, fonts, loadOptions, onChange }) => {
  const t = useTranslation()
  return (
    <div className="flex flex-col">
      <FieldLabel name={name} tooltip={tooltip} />
      <Combobox
        id={name}
        name={name}
        value={value}
        options={fonts ?? []}
        placeholder={t('typography.default_value')}
        clearLabel={t('action.clear')}
        inputAction={
          copyValue !== undefined
            ? {
                disabled: !copyValue || copyValue === value,
                Icon: CopyIcon,
                label: t('typography.copy_primary_font'),
                value: copyValue,
              }
            : undefined
        }
        emptyContent={t('typography.no_matching_fonts')}
        side="right"
        align="start"
        sideOffset={8}
        collisionPadding={8}
        onLoadOptions={loadOptions}
        onValueChange={onChange}
        renderOption={(option) => (
          <span
            className="font-normal not-italic"
            data-font-preview={cssString(renderFamily(option))}
            ref={observeFontPreview}
          >
            {option.name}
          </span>
        )}
      />
    </div>
  )
}

interface NumberFieldProps extends Omit<ComponentProps<'input'>, 'onChange' | 'value' | 'defaultValue'> {
  value?: number
  baseValue?: () => number | undefined
  onChange: (v?: number) => void
}
const NumberField: React.FC<NumberFieldProps> = ({ value, baseValue, onChange, ...props }) => {
  const ref = useRef<HTMLInputElement>(null)
  const t = useTranslation()
  const min = parseNumberInputProp(props.min)
  const max = parseNumberInputProp(props.max)
  const stepDownDisabled = value !== undefined && min !== undefined && value <= min
  const stepUpDisabled = value !== undefined && max !== undefined && value >= max

  useEffect(() => {
    if (!ref.current) return
    ref.current.value = value === undefined ? '' : String(value)
  }, [value])

  const step = (direction: -1 | 1) => {
    const input = ref.current
    if (!input) return
    const currentValue = input.valueAsNumber
    if (direction < 0 && min !== undefined && currentValue <= min) return
    if (direction > 0 && max !== undefined && currentValue >= max) return

    if (input.value === '') {
      const base = baseValue?.()
      if (base !== undefined) {
        input.value = String(base)
      }
    }

    direction < 0 ? input.stepDown() : input.stepUp()
    onChange(Number(input.value))
  }

  return (
    <div className="flex flex-col">
      {typeof props.name === 'string' && <FieldLabel name={props.name} />}
      <InputGroup>
        <InputGroupInput
          ref={ref}
          type="number"
          aria-label={props.name}
          id={typeof props.name === 'string' ? props.name : undefined}
          placeholder={t('typography.default_value')}
          defaultValue={value}
          // lazy render
          onBlur={(e) => {
            const normalized = normalizeNumberFieldValue(e.target.value, {
              min: props.min,
              max: props.max,
              step: props.step,
            })
            e.target.value = normalized === undefined ? '' : String(normalized)
            onChange(normalized)
          }}
          {...props}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
            event.preventDefault()
            step(event.key === 'ArrowUp' ? 1 : -1)
          }}
        />
        <InputGroupActions>
          <IconButton
            className="text-muted-foreground"
            disabled={stepDownDisabled}
            title={t('action.step_down')}
            Icon={MinusIcon}
            onClick={() => {
              step(-1)
            }}
          />
          <IconButton
            className="text-muted-foreground"
            disabled={stepUpDisabled}
            title={t('action.step_up')}
            Icon={PlusIcon}
            onClick={() => {
              step(1)
            }}
          />
          <span aria-hidden={value === undefined} className="flex">
            <IconButton
              className="text-muted-foreground"
              disabled={value === undefined}
              tabIndex={value === undefined ? -1 : undefined}
              title={t('action.clear')}
              Icon={XIcon}
              onClick={() => {
                if (ref.current) ref.current.value = ''
                onChange(undefined)
              }}
            />
          </span>
        </InputGroupActions>
      </InputGroup>
    </div>
  )
}

function parseNumberInputProp(value: string | number | undefined) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value !== 'string') return undefined

  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function normalizeNumberFieldValue(input: string, constraints: Pick<ComponentProps<'input'>, 'min' | 'max' | 'step'>) {
  if (input === '') return undefined

  const parsed = Number(input)
  if (!Number.isFinite(parsed)) return undefined

  const min = parseNumberInputProp(constraints.min)
  const max = parseNumberInputProp(constraints.max)
  const step = constraints.step === 'any' ? undefined : (parseNumberInputProp(constraints.step) ?? 1)
  let normalized = parsed

  if (min !== undefined) normalized = Math.max(min, normalized)
  if (max !== undefined) normalized = Math.min(max, normalized)

  if (step !== undefined && step > 0) {
    const base = min ?? 0
    normalized = base + Math.round((normalized - base) / step) * step
    normalized = Number(normalized.toFixed(12))
  }

  if (min !== undefined) normalized = Math.max(min, normalized)
  if (max !== undefined) normalized = Math.min(max, normalized)

  return Object.is(normalized, -0) ? 0 : normalized
}
