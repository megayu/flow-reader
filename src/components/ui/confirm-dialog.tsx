import { type ReactNode, useEffect, useRef } from 'react'

import { Button } from './button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from './dialog'

interface ConfirmDialogProps {
  busy?: boolean
  cancelLabel: string
  children?: ReactNode
  confirmLabel: string
  description?: ReactNode
  onClose: () => void
  onConfirm: () => void
  title: string
}

function ConfirmDialog({
  busy = false,
  cancelLabel,
  children,
  confirmLabel,
  description,
  onClose,
  onConfirm,
  title,
}: ConfirmDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!busy) cancelRef.current?.focus()
  }, [busy])

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent
        className="w-[min(24rem,calc(100vw-2rem))] max-w-none text-base"
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          cancelRef.current?.focus()
        }}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <div className="grid gap-2">
          {children}
          {description && <div className="text-muted-foreground leading-relaxed">{description}</div>}
        </div>
        <DialogFooter>
          <Button
            ref={cancelRef}
            disabled={busy}
            type="button"
            variant="secondary"
            className="focus:border-ring focus:ring-ring focus:ring-1 focus:ring-inset focus-visible:ring-1 focus-visible:ring-inset"
            onClick={onClose}
          >
            {cancelLabel}
          </Button>
          <Button type="button" variant="destructive" disabled={busy} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export { ConfirmDialog }
