export const readingStatusStyles = {
  toRead: {
    icon: 'text-amber-500',
    badge: 'bg-amber-500 text-white ring-amber-700/15',
    progress: 'bg-amber-500',
    editButton: 'bg-amber-50/95 text-amber-600 ring-amber-200 hover:bg-amber-100',
  },
  reading: {
    icon: 'text-sky-500',
    badge: 'bg-sky-500 text-white ring-sky-700/15',
    progress: 'bg-sky-500',
    editButton: 'bg-sky-50/95 text-sky-600 ring-sky-200 hover:bg-sky-100',
  },
  read: {
    icon: 'text-emerald-500',
    badge: 'bg-emerald-600 text-white ring-emerald-800/15',
    progress: 'bg-emerald-500',
    editButton: 'bg-emerald-50/95 text-emerald-600 ring-emerald-200 hover:bg-emerald-100',
  },
  unmarked: {
    progress: 'bg-sky-500',
    editButton: 'bg-popover/95 text-muted-foreground ring-border hover:bg-muted hover:text-foreground',
  },
} as const
