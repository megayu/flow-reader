import type { ComponentProps, CSSProperties, ReactElement, ReactNode } from 'react'

import type { ShortcutChordValue } from '../shortcuts'

import { ShortcutChord } from './ShortcutChord'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip'

interface AppTooltipProps {
  children: ReactElement
  content?: ReactNode
  description?: string
  disabled?: boolean
  disabledReason?: string
  label: string
  shortcut?: ShortcutChordValue
  side?: ComponentProps<typeof TooltipContent>['side']
  sideOffset?: number
  align?: ComponentProps<typeof TooltipContent>['align']
  contentStyle?: CSSProperties
}

export function AppTooltip({
  align = 'center',
  children,
  content,
  contentStyle,
  description,
  disabled = false,
  disabledReason,
  label,
  shortcut,
  side,
  sideOffset = 6,
}: AppTooltipProps) {
  if (disabled && !disabledReason) return children

  const contentLabel = disabled ? disabledReason : label

  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent
        align={align}
        className="max-w-[min(25rem,var(--radix-tooltip-content-available-width))]"
        side={side}
        sideOffset={sideOffset}
        style={contentStyle}
      >
        {content ?? (
          <>
            <span className="min-w-0 text-base font-medium wrap-break-word">{contentLabel}</span>
            {description && (
              <span className="text-muted-foreground min-w-0 text-base wrap-break-word">{description}</span>
            )}
            {!disabled && shortcut && <ShortcutChord className="ml-1.5" compact shortcut={shortcut} />}
          </>
        )}
      </TooltipContent>
    </Tooltip>
  )
}
