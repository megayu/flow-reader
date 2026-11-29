import clsx from 'clsx'
import type { FC } from 'react'

import type { ShortcutChordValue } from '../shortcuts'

interface ShortcutChordProps {
  className?: string
  compact?: boolean
  shortcut: ShortcutChordValue
}

export const ShortcutChord: FC<ShortcutChordProps> = ({ className, compact = false, shortcut }) => {
  const minimumKeyWidth = compact ? '0px' : '0.8rem'

  return (
    <span
      className={clsx(
        'text-muted-foreground inline-flex shrink-0 items-stretch gap-px overflow-hidden rounded-md whitespace-nowrap',
        className,
      )}
    >
      {shortcut.map((key, index) => (
        <kbd
          data-slot="kbd"
          className={clsx(
            'bg-muted inline-flex box-content min-w-[0.8rem] items-center justify-center px-1.5 py-0.5 text-center font-mono text-base leading-5',
            compact && 'min-w-0 px-1 py-px leading-4',
          )}
          // Padding is a multiple of 4px. Align each key plus its gap so separate chords snap consistently.
          style={
            shortcut.length > 1
              ? {
                  minWidth: `calc(round(up, max(${minimumKeyWidth}, ${key.length}ch) + 1px, 4px) - 1px)`,
                }
              : undefined
          }
          key={`${key}-${index}`}
        >
          {key}
        </kbd>
      ))}
    </span>
  )
}
