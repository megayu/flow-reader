import type * as React from 'react'

import { cn } from '@/utils'

import { type EditableControlProps, useEditableControl } from './editable-control'

type InputProps = Omit<React.ComponentProps<'input'>, 'ref'> &
  EditableControlProps & {
    before?: React.ReactNode
    after?: React.ReactNode
    afterClassName?: string
    containerClassName?: string
    containerRef?: React.Ref<HTMLDivElement>
    containerVariant?: 'ghost'
    ref?: React.Ref<HTMLInputElement>
  }

function Input({
  before,
  after,
  afterClassName,
  containerClassName,
  containerRef,
  containerVariant,
  className,
  ...props
}: InputProps) {
  const editableControl = useEditableControl(props)
  const hasInlineContent = before != null || after != null

  const field = (
    <input
      data-slot="input"
      className={cn(
        'file:text-foreground placeholder:text-muted-foreground disabled:bg-input/50 dark:disabled:bg-input/80 h-8 w-full min-w-0 px-2.5 py-1 text-base transition-colors outline-none file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-base file:font-medium disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50',
        hasInlineContent
          ? 'h-full flex-1 rounded-none border-0 bg-transparent py-0 leading-none'
          : 'border-input aria-invalid:border-destructive dark:bg-input/30 dark:aria-invalid:border-destructive/50 rounded-lg border bg-transparent',
        className,
      )}
      {...editableControl}
    />
  )

  if (!hasInlineContent) return field

  return (
    <div
      ref={containerRef}
      data-slot="input-container"
      className={cn(
        'bg-background flex h-8 items-center rounded-lg transition-colors',
        containerVariant !== 'ghost' && 'border-input border dark:bg-input/30',
        containerClassName,
      )}
    >
      {before}
      {field}
      {after != null && <div className={cn('flex shrink-0 items-center gap-0.5 pr-1', afterClassName)}>{after}</div>}
    </div>
  )
}

export { Input }
