import { useCallback } from 'react'

import { useNotify } from '../components/ui/notificationContext'
import type { BookImportResult } from '../storage'

import { useTranslation } from './useTranslation'

export function useBookImportNotifications() {
  const notify = useNotify()
  const t = useTranslation()

  return useCallback(
    (result: BookImportResult) => {
      const { imported } = result
      const failed = result.failures.length
      const skipped = result.skipped.length
      const warnings = []
      if (result.librarySaveFailed) warnings.push(t('import.result.unsaved'))
      if (result.folderTagsFailed) warnings.push(t('import.result.folder_tags_failed'))
      const warning = skipped > 0 || warnings.length > 0
      if (imported === 0 && failed === 0 && !warning) return

      notify({
        autoCloseMs: failed > 0 || warning ? false : undefined,
        description: warnings.join(' ') || undefined,
        items:
          failed > 0 || skipped > 0
            ? [
                ...result.failures.map((failure) => `× ${failure.filename}`),
                ...result.skipped.map((filename) => `- ${filename}`),
              ]
            : undefined,
        title: t('import.result.summary', imported, failed, skipped),
        type: failed > 0 ? 'error' : warning ? 'warning' : 'success',
      })
    },
    [notify, t],
  )
}
