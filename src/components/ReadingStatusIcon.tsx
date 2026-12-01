import clsx from 'clsx'
import { BookCheck, BookMarked, BookOpen, BookPlus, Circle, CircleX } from 'lucide-react'

import { readingStatusStyles } from '../library/readingStatusStyles'
import type { ReadingStatus } from '../storage'

interface ReadingStatusIconProps {
  className?: string
  intent?: 'status' | 'edit' | 'remove'
  status?: ReadingStatus | null
  size?: number
  tone?: 'status' | 'current'
}

const iconMap = {
  toRead: BookMarked,
  reading: BookOpen,
  read: BookCheck,
} as const

export function ReadingStatusIcon({
  className,
  intent = 'status',
  status,
  size = 17,
  tone = 'status',
}: ReadingStatusIconProps) {
  const Icon = status ? iconMap[status] : intent === 'remove' ? CircleX : intent === 'edit' ? BookPlus : Circle

  return (
    <Icon
      size={size}
      strokeWidth={2.2}
      className={clsx(
        'shrink-0',
        tone === 'status' &&
          (status
            ? readingStatusStyles[status].icon
            : intent === 'remove'
              ? 'text-destructive'
              : 'text-muted-foreground'),
        className,
      )}
    />
  )
}
