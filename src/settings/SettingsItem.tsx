import clsx from 'clsx'
import type { ReactNode } from 'react'

const controlColumns = {
  auto: '[--settings-control-column:auto]',
  field: '[--settings-control-column:min(16rem,50%)]',
  wide: '[--settings-control-column:minmax(14rem,28rem)]',
}

interface SettingsItemProps {
  children?: ReactNode
  controlId?: string
  controlWidth?: keyof typeof controlColumns
  description?: ReactNode
  title: string
  titleAction?: ReactNode
}

export function SettingsItem({
  title,
  titleAction,
  children,
  controlId,
  controlWidth = 'auto',
  description,
}: SettingsItemProps) {
  const heading = <h3 className="text-base leading-tight font-semibold text-(--flow-text)">{title}</h3>
  const information = (
    <>
      {titleAction ? (
        <div className="flex min-w-0 items-center gap-2">
          {heading}
          <div className="flex shrink-0 items-center">{titleAction}</div>
        </div>
      ) : (
        heading
      )}
      {description && <p className="text-muted-foreground mt-0 py-0 text-sm leading-snug">{description}</p>}
    </>
  )

  return (
    <div
      className={clsx(
        'grid min-h-8 grid-cols-[minmax(0,1fr)_var(--settings-control-column)] items-center gap-x-6',
        controlColumns[controlWidth],
      )}
    >
      {controlId ? (
        <label htmlFor={controlId} className="min-w-0 cursor-pointer">
          {information}
        </label>
      ) : (
        <div className="min-w-0">{information}</div>
      )}
      <div className="grid min-h-8 min-w-0 grid-cols-[minmax(0,1fr)] items-center">{children}</div>
    </div>
  )
}
