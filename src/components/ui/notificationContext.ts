import { createContext, useContext } from 'react'

export const DEFAULT_NOTIFICATION_AUTO_CLOSE_MS = 5000

export type NotificationType = 'success' | 'warning' | 'error'

export interface NotificationInput {
  action?: {
    label: string
    onClick: () => void
  }
  autoCloseMs?: number | false
  description?: string
  items?: string[]
  replaceKey?: string
  title: string
  type: NotificationType
}

export interface NotificationContextValue {
  dismiss: (idOrReplaceKey: number | string) => void
  notify: (notification: NotificationInput) => number
}

export const NotificationContext = createContext<NotificationContextValue | undefined>(undefined)

export function useNotifications() {
  const context = useContext(NotificationContext)
  if (!context) {
    throw new Error('Notification hooks must be used within NotificationProvider')
  }
  return context
}

export function useNotify() {
  return useNotifications().notify
}
