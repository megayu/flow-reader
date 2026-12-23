import clsx from 'clsx'
import {
  ChevronDownIcon,
  ChevronRightIcon,
  FoldVerticalIcon,
  SquareCheckBigIcon,
  SquareIcon,
  UnfoldVerticalIcon,
} from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'

import { formatErrorMessage } from '../errorMessage'
import { useStringSet } from '../hooks/useStringSet'
import { useTranslation } from '../hooks/useTranslation'
import type { MessageKey } from '../locales'
import type {
  TextImportChapterPreview,
  TextImportEncodingOption,
  TextImportPreview,
  TextImportSelection,
} from '../storage'
import { getTextImportEncodings, previewTextImportPaths } from '../storage'

import { AppTooltip } from './AppTooltip'
import { Button } from './ui/button'
import { Checkbox } from './ui/checkbox'
import { Dialog, DialogContent, DialogTitle } from './ui/dialog'
import { Input } from './ui/input'
import { useNotify } from './ui/notificationContext'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import { TruncatedLabel } from './ui/truncated-label'

interface TextImportDialogProps {
  defaultCopySourceFiles?: boolean
  paths: string[]
  openAfterImport?: boolean
  onClose: () => void
  onImport: (imports: TextImportSelection[], openAfterImport: boolean, copySourceFiles?: boolean) => void
}

const textImportStatusMessageKeys = {
  ready: 'text_import.status.ready',
  needsReview: 'text_import.status.needs_review',
  error: 'text_import.status.error',
  skipped: 'text_import.status.skipped',
} satisfies Record<TextImportPreview['status'], MessageKey>

interface ChapterPreviewNode extends TextImportChapterPreview {
  key: string
  children: ChapterPreviewNode[]
}

interface PreviewBatch {
  paths: string[]
  encodings: Record<string, string>
  items: TextImportPreview[]
}

async function loadPreviews(paths: string[], encodings: Record<string, string>, previous: PreviewBatch | null) {
  if (previous?.paths !== paths) return previewTextImportPaths(paths, encodings)

  // Diff against the last completed batch, including changes that superseded a pending request.
  const pending = previous.items
    .filter(({ path }) => previous.encodings[path] !== encodings[path])
    .map(({ path }) => path)
  if (!pending.length) return previous.items
  const overrides = Object.fromEntries(pending.map((path) => [path, encodings[path] ?? 'auto']))
  const updates = await previewTextImportPaths(pending, overrides)
  const changed = new Map(updates.map((item) => [item.path, item]))
  return previous.items.map((item) => changed.get(item.path) ?? item)
}

export const TextImportDialog: React.FC<TextImportDialogProps> = ({
  defaultCopySourceFiles,
  paths,
  openAfterImport = false,
  onClose,
  onImport,
}) => {
  const t = useTranslation()
  const notify = useNotify()
  const titleId = useId()
  const [encodings, setEncodings] = useState<TextImportEncodingOption[]>([])
  const [previews, setPreviews] = useState<TextImportPreview[]>([])
  const [autoDetectedEncodingLabels, setAutoDetectedEncodingLabels] = useState<Record<string, string>>({})
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set())
  const [activePath, setActivePath] = useState(paths[0])
  const [encodingOverrides, setEncodingOverrides] = useState<Record<string, string>>({})
  const [titleOverrides, setTitleOverrides] = useState<Record<string, string>>({})
  const [creatorOverrides, setCreatorOverrides] = useState<Record<string, string>>({})
  const [copySourceFiles, setCopySourceFiles] = useState(defaultCopySourceFiles ?? false)
  const [previewSplit, setPreviewSplit] = useState(44)
  const previewAreaRef = useRef<HTMLDivElement>(null)
  const previewButtonRefs = useRef(new Map<string, HTMLButtonElement>())
  const hasFocusedInitialPreviewRef = useRef(false)
  const splitDragRef = useRef<
    | {
        pointerId: number
        startX: number
        startSplit: number
        width: number
      }
    | undefined
  >(undefined)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const initializedSelectionRef = useRef(false)
  const lastPreview = useRef<PreviewBatch | null>(null)
  useEffect(() => {
    getTextImportEncodings().then(setEncodings).catch(console.error)
  }, [])

  useEffect(() => {
    if (!paths.length) return

    let disposed = false
    setError('')
    setLoading(true)
    const previous = lastPreview.current
    loadPreviews(paths, encodingOverrides, previous)
      .then((items) => {
        if (disposed || items === previous?.items) return
        lastPreview.current = { paths, encodings: encodingOverrides, items }
        setPreviews(items)
        const currentPaths = new Set(items.map((item) => item.path))
        const initializeSelection = !initializedSelectionRef.current
        initializedSelectionRef.current = true
        setSelectedPaths((current) => {
          const next = new Set([...current].filter((path) => currentPaths.has(path)))
          for (const item of items) {
            if (initializeSelection && item.selected) next.add(item.path)
            if (item.status === 'error' || item.status === 'skipped') next.delete(item.path)
          }
          return next
        })
        if (previous?.paths === paths) return
        setActivePath((current) => (current && currentPaths.has(current) ? current : items[0]?.path))
        setAutoDetectedEncodingLabels((current) => {
          const next = { ...current }
          for (const item of items) {
            if (next[item.path] === undefined) next[item.path] = item.encodingLabel
          }
          return next
        })
        setTitleOverrides((current) => {
          const next = { ...current }
          for (const item of items) {
            if (next[item.path] === undefined) next[item.path] = item.title
          }
          return next
        })
        setCreatorOverrides((current) => {
          const next = { ...current }
          for (const item of items) {
            if (next[item.path] === undefined) next[item.path] = item.creator ?? ''
          }
          return next
        })
      })
      .catch((error) => {
        if (!disposed) {
          const message = formatErrorMessage(error)
          setError(message)
          notify({
            autoCloseMs: false,
            description: message,
            title: t('error.txt_preview_failed'),
            type: 'error',
          })
        }
      })
      .finally(() => {
        if (!disposed) setLoading(false)
      })

    return () => {
      disposed = true
    }
  }, [encodingOverrides, t, notify, paths])

  useEffect(() => {
    return () => {
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
  }, [])

  const resizePreviewSplit = (pointerId: number, clientX: number) => {
    const drag = splitDragRef.current
    if (!drag || pointerId !== drag.pointerId) return

    const delta = ((clientX - drag.startX) / drag.width) * 100
    setPreviewSplit(Math.min(72, Math.max(28, drag.startSplit + delta)))
  }
  const finishPreviewSplit = (pointerId: number) => {
    if (splitDragRef.current?.pointerId !== pointerId) return

    splitDragRef.current = undefined
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
  }

  const activePreview = useMemo(
    () => previews.find((preview) => preview.path === activePath) ?? previews[0],
    [activePath, previews],
  )

  useEffect(() => {
    if (hasFocusedInitialPreviewRef.current || !activePreview) return

    const activeButton = previewButtonRefs.current.get(activePreview.path)
    if (!activeButton) return

    activeButton.focus({ preventScroll: true })
    hasFocusedInitialPreviewRef.current = true
  }, [activePreview])

  const toggleSelected = (preview: TextImportPreview) => {
    if (preview.status === 'error' || preview.status === 'skipped') return
    setSelectedPaths((current) => {
      const next = new Set(current)
      if (next.has(preview.path)) {
        next.delete(preview.path)
      } else {
        next.add(preview.path)
      }
      return next
    })
  }

  const canImport = !loading && !error && selectedPaths.size > 0
  const importSelected = () => {
    if (!canImport) return

    const selectedImports: TextImportSelection[] = []
    for (const preview of previews) {
      if (!selectedPaths.has(preview.path)) continue
      selectedImports.push({
        path: preview.path,
        encoding: encodingOverrides[preview.path] ?? preview.encoding,
        title: (titleOverrides[preview.path] ?? preview.title).trim(),
        creator: (creatorOverrides[preview.path] ?? preview.creator ?? '').trim(),
      })
    }

    onClose()
    onImport(selectedImports, openAfterImport, defaultCopySourceFiles === undefined ? undefined : copySourceFiles)
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        aria-labelledby={titleId}
        showCloseButton={false}
        className="grid h-[min(40rem,calc(100vh-3rem))] w-[min(58rem,calc(100vw-1.5rem))] max-w-none grid-cols-[12rem_minmax(0,1fr)] gap-0 overflow-hidden p-0"
      >
        <aside className="border-border flex min-h-0 flex-col border-r bg-(--flow-bg-sidebar)">
          <div className="border-border border-b px-3 py-3">
            <DialogTitle id={titleId}>{t('text_import.title')}</DialogTitle>
          </div>
          <div
            className="scroll min-h-0 flex-1 overflow-y-auto p-2"
            style={{ scrollbarGutter: 'auto' }}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return

              event.preventDefault()
              const offset = event.key === 'ArrowDown' ? 1 : -1
              let currentPath = activePath
              for (const [path, button] of previewButtonRefs.current) {
                if (button === button.ownerDocument.activeElement) {
                  currentPath = path
                  break
                }
              }
              const currentIndex = previews.findIndex((preview) => preview.path === currentPath)
              const nextIndex = Math.min(previews.length - 1, Math.max(0, currentIndex + offset))
              const nextPath = previews[nextIndex]?.path
              if (!nextPath || nextPath === currentPath) return

              setActivePath(nextPath)
              const nextButton = previewButtonRefs.current.get(nextPath)
              nextButton?.focus({ preventScroll: true })
              nextButton?.scrollIntoView({ block: 'nearest' })
            }}
          >
            {previews.map((preview) => {
              const selected = selectedPaths.has(preview.path)
              const active = activePreview?.path === preview.path
              const Icon = selected ? SquareCheckBigIcon : SquareIcon
              return (
                <button
                  key={preview.path}
                  ref={(element) => {
                    if (element) {
                      previewButtonRefs.current.set(preview.path, element)
                    } else {
                      previewButtonRefs.current.delete(preview.path)
                    }
                  }}
                  type="button"
                  className={clsx(
                    'mb-1 flex w-full cursor-pointer items-start gap-2 rounded-lg px-2 py-2 text-left hover:bg-(--flow-bg-control-hover)',
                    active && 'text-foreground bg-(--flow-accent-bg) ring-1 ring-(--flow-accent-border) ring-inset',
                  )}
                  onClick={() => setActivePath(preview.path)}
                >
                  <Icon
                    size={18}
                    className={clsx(
                      'mt-0.5 shrink-0',
                      (preview.status === 'error' || preview.status === 'skipped') && 'opacity-30',
                    )}
                    onClick={(event) => {
                      event.stopPropagation()
                      toggleSelected(preview)
                    }}
                  />
                  <span className="min-w-0 flex-1">
                    <TruncatedLabel className="block text-base leading-normal">{preview.filename}</TruncatedLabel>
                    <TruncatedLabel className="text-muted-foreground mt-0.5 block text-base leading-normal">
                      {preview.encodingLabel} · {t(textImportStatusMessageKeys[preview.status])}
                    </TruncatedLabel>
                  </span>
                </button>
              )
            })}
            {!loading && !previews.length && (
              <div className="text-muted-foreground px-2 py-6 text-base">{t('text_import.empty')}</div>
            )}
          </div>
        </aside>

        <main className="flex min-h-0 min-w-0 flex-col">
          <div className="border-border shrink-0 border-b px-4 py-3">
            {activePreview && (
              <div
                className="grid gap-3"
                style={{
                  gridTemplateColumns: 'repeat(auto-fit, minmax(10rem, 1fr))',
                }}
              >
                <label className="grid gap-1">
                  <span className="text-muted-foreground text-base">{t('text_import.book_title')}</span>
                  <Input
                    value={titleOverrides[activePreview.path] ?? ''}
                    onValueChange={(value) => {
                      setTitleOverrides((current) => ({
                        ...current,
                        [activePreview.path]: value,
                      }))
                    }}
                  />
                </label>
                <label className="grid gap-1">
                  <span className="text-muted-foreground text-base">{t('book.author')}</span>
                  <Input
                    value={creatorOverrides[activePreview.path] ?? ''}
                    onValueChange={(value) => {
                      setCreatorOverrides((current) => ({
                        ...current,
                        [activePreview.path]: value,
                      }))
                    }}
                  />
                </label>
                <label className="grid gap-1">
                  <span className="text-muted-foreground text-base">{t('text_import.encoding')}</span>
                  <Select
                    value={encodingOverrides[activePreview.path] ?? 'auto'}
                    onValueChange={(value) => {
                      setEncodingOverrides((current) => ({
                        ...current,
                        [activePreview.path]: value,
                      }))
                    }}
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {encodings.map((encoding) => (
                        <SelectItem key={encoding.id} value={encoding.id}>
                          {encoding.id === 'auto'
                            ? `${encoding.label} (${autoDetectedEncodingLabels[activePreview.path] ?? activePreview.encodingLabel})`
                            : encoding.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </label>
              </div>
            )}
          </div>

          {activePreview ? (
            <div
              ref={previewAreaRef}
              data-testid="text-import-preview-grid"
              className="grid min-h-0 flex-1 overflow-hidden"
              style={{
                gridTemplateColumns: `minmax(0,${previewSplit}fr) 0.75rem minmax(0,${100 - previewSplit}fr)`,
              }}
            >
              <ChapterPreview key={activePreview.path} chapters={activePreview.chapters} />
              <div
                data-flow-text-import-splitter
                className="group flex h-full cursor-col-resize items-stretch justify-center"
                onPointerDown={(event) => {
                  const width = previewAreaRef.current?.clientWidth
                  if (!width) return
                  event.currentTarget.setPointerCapture(event.pointerId)
                  splitDragRef.current = {
                    pointerId: event.pointerId,
                    startX: event.clientX,
                    startSplit: previewSplit,
                    width,
                  }
                  document.body.style.cursor = 'col-resize'
                  document.body.style.userSelect = 'none'
                  event.preventDefault()
                }}
                onPointerMove={(event) => resizePreviewSplit(event.pointerId, event.clientX)}
                onPointerUp={(event) => finishPreviewSplit(event.pointerId)}
                onPointerCancel={(event) => finishPreviewSplit(event.pointerId)}
                onLostPointerCapture={(event) => finishPreviewSplit(event.pointerId)}
              >
                <div className="bg-border group-hover:bg-ring/60 h-full w-px transition-colors" />
              </div>
              <section className="flex min-h-0 min-w-0 flex-col py-4 pr-4 pl-2">
                <h3 className="mb-2 text-base font-semibold">{t('text_import.sample')}</h3>
                <pre className="scroll min-h-0 flex-1 overflow-auto rounded-lg bg-(--flow-bg-panel) p-3 font-sans text-base whitespace-pre-wrap">
                  {activePreview.sample}
                </pre>
              </section>
            </div>
          ) : (
            <div className="text-muted-foreground flex min-h-0 flex-1 items-center justify-center p-4 text-base">
              {loading ? t('text_import.loading') : t('text_import.empty')}
            </div>
          )}

          <div className="border-border flex shrink-0 items-center justify-between gap-3 border-t bg-(--flow-bg-panel) px-4 py-3">
            <div className="flex min-w-0 flex-1 items-center gap-3">
              {defaultCopySourceFiles !== undefined && (
                <label
                  htmlFor="text-import-copy-source"
                  className="flex min-w-0 cursor-pointer items-center gap-2 text-base"
                >
                  <Checkbox
                    id="text-import-copy-source"
                    className="size-5 after:inset-x-0"
                    checked={copySourceFiles}
                    onCheckedChange={(checked) => setCopySourceFiles(checked === true)}
                  />
                  <span className="truncate">{t('text_import.copy_source')}</span>
                </label>
              )}
              <div className="text-destructive min-w-0 truncate text-base">{error || activePreview?.message || ''}</div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button variant="secondary" onClick={onClose}>
                {t('action.cancel')}
              </Button>
              <Button disabled={!canImport} onClick={importSelected}>
                {t('home.import')}
              </Button>
            </div>
          </div>
        </main>
      </DialogContent>
    </Dialog>
  )
}

const ChapterPreview: React.FC<{ chapters: TextImportChapterPreview[] }> = ({ chapters }) => {
  const t = useTranslation()
  const [collapsedKeys, { replace: replaceCollapsedKeys, reset: resetCollapsedKeys, toggle: toggleChapter }] =
    useStringSet()
  const chapterTree = useMemo(() => buildChapterTree(chapters), [chapters])
  const collapsibleKeys = useMemo(() => collectCollapsibleChapterKeys(chapterTree), [chapterTree])
  const expanded = collapsibleKeys.some((key) => !collapsedKeys.has(key))
  const toggleAllLabel = t(expanded ? 'action.collapse_all' : 'action.expand_all')

  return (
    <section className="flex min-h-0 min-w-0 flex-col py-4 pr-2 pl-4">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="text-base font-semibold">{t('text_import.chapters')}</h3>
        {!!collapsibleKeys.length && (
          <AppTooltip label={toggleAllLabel}>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={toggleAllLabel}
              onClick={() => (expanded ? replaceCollapsedKeys(collapsibleKeys) : resetCollapsedKeys())}
            >
              {expanded ? <FoldVerticalIcon className="size-4.5" /> : <UnfoldVerticalIcon className="size-4.5" />}
            </Button>
          </AppTooltip>
        )}
      </div>
      <div className="scroll scrollbar-visible min-h-0 flex-1 overflow-auto rounded-lg bg-(--flow-bg-panel) p-2 text-base">
        <ChapterPreviewTree nodes={chapterTree} collapsedKeys={collapsedKeys} onToggle={toggleChapter} />
      </div>
    </section>
  )
}

interface ChapterPreviewTreeProps {
  nodes: ChapterPreviewNode[]
  collapsedKeys: Set<string>
  onToggle: (key: string) => void
  depth?: number
}

const ChapterPreviewTree: React.FC<ChapterPreviewTreeProps> = ({ nodes, collapsedKeys, onToggle, depth = 0 }) => {
  if (!nodes.length) return null

  if (nodes.every((node) => !node.children.length)) {
    return (
      <pre className="font-sans text-base whitespace-pre-wrap" style={{ paddingLeft: depth ? depth * 16 : 0 }}>
        {nodes.map((node) => node.title).join('\n')}
      </pre>
    )
  }

  return (
    <div className="space-y-1">
      {nodes.map((node) => {
        const hasChildren = node.children.length > 0
        const collapsed = collapsedKeys.has(node.key)
        const Icon = collapsed ? ChevronRightIcon : ChevronDownIcon

        return (
          <div key={node.key}>
            <button
              type="button"
              className={clsx(
                'flex w-full items-center gap-1 rounded-sm py-1 pr-2 text-left hover:bg-(--flow-bg-control-hover)',
                hasChildren ? 'text-muted-foreground' : 'text-muted-foreground/80',
              )}
              style={{ paddingLeft: depth * 16 }}
              onClick={() => {
                if (hasChildren) onToggle(node.key)
              }}
            >
              <Icon size={18} className={clsx('text-muted-foreground shrink-0', !hasChildren && 'invisible')} />
              <span className="min-w-0 flex-1 wrap-break-word">{node.title}</span>
            </button>
            {hasChildren && !collapsed && (
              <ChapterPreviewTree
                nodes={node.children}
                collapsedKeys={collapsedKeys}
                onToggle={onToggle}
                depth={depth + 1}
              />
            )}
          </div>
        )
      })}
    </div>
  )
}

function buildChapterTree(chapters: TextImportChapterPreview[]) {
  const roots: ChapterPreviewNode[] = []
  const stack: ChapterPreviewNode[] = []

  chapters.forEach((chapter, index) => {
    const node: ChapterPreviewNode = {
      ...chapter,
      key: `${index}:${chapter.level}:${chapter.title}`,
      children: [],
    }

    while (stack.length) {
      const last = stack[stack.length - 1]
      if (!last || last.level < node.level) break
      stack.pop()
    }

    const parent = stack[stack.length - 1]
    if (parent) {
      parent.children.push(node)
    } else {
      roots.push(node)
    }
    stack.push(node)
  })

  return roots
}

function collectCollapsibleChapterKeys(nodes: ChapterPreviewNode[]) {
  const keys: string[] = []
  const visit = (node: ChapterPreviewNode) => {
    if (node.children.length) keys.push(node.key)
    node.children.forEach(visit)
  }
  nodes.forEach(visit)
  return keys
}
