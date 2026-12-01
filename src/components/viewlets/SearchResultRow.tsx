import type { ComponentProps } from 'react'

import { readerPageTooltipContentStyle } from '../appTooltipStyles'
import { Row } from '../Row'

interface SearchResultRowProps extends Omit<ComponentProps<typeof Row>, 'title' | 'label' | 'description'> {
  label: string
  description?: string
}

export function SearchResultRow({ label, description, ...props }: SearchResultRowProps) {
  return (
    <Row
      {...props}
      title={description ? `${description} / ${label}` : label}
      label={label}
      description={description}
      tooltipContentStyle={readerPageTooltipContentStyle}
    />
  )
}
