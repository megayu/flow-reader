import { type LucideIcon, XIcon } from 'lucide-react'
import type { ComponentProps, RefObject } from 'react'

import { Button as UiButton } from '../components/ui/button'
import { Input } from '../components/ui/input'

interface LibraryFilterInputProps extends Omit<ComponentProps<typeof Input>, 'className' | 'ref'> {
  clearLabel?: string
  Icon: LucideIcon
  inputRef?: RefObject<HTMLInputElement | null>
  onClear?: () => void
}

export function LibraryFilterInput({ clearLabel, Icon, inputRef, onClear, ...props }: LibraryFilterInputProps) {
  return (
    <Input
      {...props}
      ref={inputRef}
      className="h-6 px-1 text-sm transition-none"
      containerClassName="h-7 min-w-0 flex-1 gap-1 rounded-md bg-transparent px-1.5 dark:bg-transparent"
      before={<Icon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />}
      afterClassName="-mr-1 pr-0"
      after={
        onClear && (
          <UiButton
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={clearLabel}
            className="text-muted-foreground hover:text-foreground size-6 shrink-0 rounded-sm"
            onPointerDown={(event) => {
              if (event.button === 0) event.preventDefault()
            }}
            onClick={onClear}
          >
            <XIcon aria-hidden className="size-4.5" />
          </UiButton>
        )
      }
    />
  )
}
