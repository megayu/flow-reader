import clsx from 'clsx'
import { ClipboardPasteIcon, CopyIcon, PlusIcon, RotateCcwIcon } from 'lucide-react'
import { type Ref, useImperativeHandle, useMemo, useRef, useState } from 'react'
import { HexColorPicker } from 'react-colorful'

import { normalizeHexColor } from '../color'
import { useTranslation } from '../hooks/useTranslation'
import { defaultAccentColor } from '../styles/theme'
import { copy } from '../utils'

import { IconButton } from './IconButton'
import { Button } from './ui/button'
import { Input } from './ui/input'

const colorSlotCount = 9

export interface ColorPickerPopoverHandle {
  cancel(): void
}

interface ColorPickerPopoverProps {
  className?: string
  defaultValue: string
  ref?: Ref<ColorPickerPopoverHandle>
  value: string
  onApply: (color: string) => void
  onCancel: () => void
  onPreview: (color: string) => void
}

export const ColorPickerPopover: React.FC<ColorPickerPopoverProps> = ({
  className,
  defaultValue,
  ref,
  value,
  onApply,
  onCancel,
  onPreview,
}) => {
  const initialColorRef = useRef(normalizeHexColor(value) ?? defaultValue)
  const normalizedDefault = normalizeHexColor(defaultValue) ?? defaultAccentColor
  const [draft, setDraft] = useState(initialColorRef.current)
  const [input, setInput] = useState(initialColorRef.current)
  const [slots, setSlots] = useState<(string | undefined)[]>(() => Array.from({ length: colorSlotCount }))
  const t = useTranslation()

  const cancel = () => {
    if (value !== initialColorRef.current) onPreview(initialColorRef.current)
    onCancel()
  }
  useImperativeHandle(ref, () => ({ cancel }))

  const slotItems = useMemo(
    () =>
      Array.from({ length: colorSlotCount }, (_, index) => ({
        id: `slot-${index}`,
        color: slots[index],
      })),
    [slots],
  )
  const updateDraft = (color: string) => {
    const normalized = normalizeHexColor(color)
    if (!normalized) return

    setDraft(normalized)
    setInput(normalized)
    onPreview(normalized)
  }

  const saveDraftToSlot = () => {
    setSlots((prev) => {
      const next = Array.from({ length: colorSlotCount }, (_, i) => prev[i])
      const filledColors = next.filter(Boolean)
      if (filledColors.includes(draft)) return next

      const emptyIndex = next.findIndex((color) => !color)
      if (emptyIndex >= 0) {
        next[emptyIndex] = draft
        return next
      }

      return next
    })
  }

  return (
    <div
      className={clsx(
        'text-muted-foreground ring-border bg-background w-72 min-w-min rounded-lg p-3 shadow-lg ring-1 ring-inset',
        className,
      )}
      onClick={(e) => e.stopPropagation()}
    >
      <HexColorPicker color={draft} onChange={updateDraft} className="h-36! w-full!" />
      <div className="mt-3 flex items-center gap-2">
        <div className="ring-border h-8 w-8 shrink-0 rounded-sm ring-1 ring-inset" style={{ backgroundColor: draft }} />
        <Input
          value={input}
          focusBehavior="select-all"
          className="textfield text-muted-foreground h-8 min-w-0 flex-1 rounded-none border-0 bg-transparent px-2 font-mono text-base"
          onValueChange={(next) => {
            setInput(next)

            const normalized = normalizeHexColor(next)
            if (!normalized) return

            setDraft(normalized)
            onPreview(normalized)
          }}
          onBlur={() => setInput(draft)}
        />
        <IconButton
          title={t('color_picker.copy')}
          Icon={CopyIcon}
          className="text-muted-foreground"
          onClick={() => {
            copy(draft).catch(() => undefined)
          }}
        />
        <IconButton
          title={t('color_picker.paste')}
          Icon={ClipboardPasteIcon}
          className="text-muted-foreground"
          onClick={() => {
            navigator.clipboard
              ?.readText()
              .then(updateDraft)
              .catch(() => undefined)
          }}
        />
      </div>
      <div className="mt-3 grid grid-cols-9 gap-1">
        {slotItems.map(({ id, color }) => (
          <button
            type="button"
            key={id}
            aria-label={color ? color : t('color_picker.save_slot')}
            className="bg-popover ring-border h-6 rounded-sm ring-1 ring-inset"
            style={color ? { backgroundColor: color } : undefined}
            onClick={() => {
              if (color) {
                updateDraft(color)
              } else {
                saveDraftToSlot()
              }
            }}
          />
        ))}
      </div>
      <div className="mt-3 flex items-center justify-between gap-2">
        <div className="flex gap-2">
          <IconButton title={t('color_picker.save_slot')} Icon={PlusIcon} onClick={saveDraftToSlot} />
          <IconButton title={t('action.reset')} Icon={RotateCcwIcon} onClick={() => updateDraft(normalizedDefault)} />
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" size="sm" onClick={cancel}>
            {t('action.cancel')}
          </Button>
          <Button size="sm" onClick={() => onApply(draft)}>
            {t('color_picker.apply')}
          </Button>
        </div>
      </div>
    </div>
  )
}
