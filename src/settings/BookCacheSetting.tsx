import { useState } from 'react'

import { BlockingProgressPanel } from '@/components/BlockingProgressPanel'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { useNotify } from '@/components/ui/notificationContext'
import { useTranslation } from '@/hooks/useTranslation'
import { reader } from '@/models/reader'
import { useSetBookCacheClearing } from '@/state'
import { type BookCacheClearProgress, clearBookCaches } from '@/storage'

import { SettingsItem } from './SettingsItem'

export function BookCacheSetting() {
  const t = useTranslation()
  const notify = useNotify()
  const setBookCacheClearing = useSetBookCacheClearing()
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [discardUnexportedEdits, setDiscardUnexportedEdits] = useState(false)
  const [progress, setProgress] = useState<BookCacheClearProgress>()

  const closeConfirm = () => {
    setConfirmOpen(false)
    setDiscardUnexportedEdits(false)
  }

  const clear = async () => {
    const discardEdits = discardUnexportedEdits
    const preservedUnpackedBookIds = reader.getOpenBookIds()
    setConfirmOpen(false)
    setBookCacheClearing(true)
    try {
      await clearBookCaches(discardEdits, preservedUnpackedBookIds, setProgress)
      notify({ type: 'success', title: t('settings.book_cache.complete') })
    } catch (clearError) {
      console.error(clearError)
      notify({ type: 'error', title: t('settings.book_cache.error') })
    } finally {
      setProgress(undefined)
      setBookCacheClearing(false)
      setDiscardUnexportedEdits(false)
    }
  }

  return (
    <>
      <SettingsItem title={t('settings.book_cache.title')} description={t('settings.book_cache.description')}>
        <Button
          type="button"
          variant="secondary"
          onClick={() => {
            setDiscardUnexportedEdits(false)
            setConfirmOpen(true)
          }}
        >
          {t('settings.book_cache.clear')}
        </Button>
      </SettingsItem>
      {confirmOpen && (
        <ConfirmDialog
          title={t('settings.book_cache.confirm')}
          description={discardUnexportedEdits && t('settings.book_cache.discard_warning')}
          cancelLabel={t('action.cancel')}
          confirmLabel={t('settings.book_cache.clear')}
          onClose={closeConfirm}
          onConfirm={() => {
            void clear()
          }}
        >
          <label
            htmlFor="settings-book-cache-discard-edits"
            className="flex min-h-8 cursor-pointer items-center gap-2 text-(--flow-text)"
          >
            <Checkbox
              id="settings-book-cache-discard-edits"
              checked={discardUnexportedEdits}
              onCheckedChange={(checked) => setDiscardUnexportedEdits(checked === true)}
            />
            <span>{t('settings.book_cache.discard_edits')}</span>
          </label>
        </ConfirmDialog>
      )}
      {progress && (
        <BlockingProgressPanel
          blockKeyboard
          title={t('settings.book_cache.clearing')}
          completed={progress.completed}
          total={progress.total}
        />
      )}
    </>
  )
}
