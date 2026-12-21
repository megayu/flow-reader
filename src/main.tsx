import './styles.css'

import { invoke } from '@tauri-apps/api/core'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import type { CloseRequestedEvent } from '@tauri-apps/api/window'
import { createRoot } from 'react-dom/client'

import { collectAppCloseState } from './app/closeState'
import { FlowReader } from './app/FlowReader'
import { installReloadShortcut, installSettingsShortcut } from './keyboard'
import { reader } from './models/reader'
import { reloadCurrentView, restoreBookAfterReload } from './reader/reload'
import { initializeWindowUiState, useAppStore, type WindowUiState } from './state'
import { db } from './storage/client'

const root = document.getElementById('root')
if (!root) throw new Error('Flow Reader root element was not found')
const appRoot = root
installReloadShortcut(document, reloadCurrentView)
installSettingsShortcut(document, () => useAppStore.getState().setSettingsDialogOpen(true))
void trackImageResourceActivity().catch(console.error)

async function trackImageResourceActivity() {
  document.addEventListener('visibilitychange', () => reader.refreshImageResourceActivity())
  useAppStore.subscribe((state, previous) => {
    if (state.viewMode !== previous.viewMode) reader.refreshImageResourceActivity()
  })

  const win = getCurrentWebviewWindow()
  let sawFocusEvent = false
  await win.onFocusChanged(({ payload }) => {
    sawFocusEvent = true
    reader.setImageWindowFocused(payload)
  })
  const focused = await win.isFocused()
  // A native event takes precedence over the asynchronous initial snapshot.
  if (!sawFocusEvent) reader.setImageWindowFocused(focused)
}

const windowUiStateReady = invoke<WindowUiState>('get_window_ui_state').then(initializeWindowUiState)
const recentBooksReady = db.recentBooks.get().catch((error) => {
  console.error(error)
  return []
})

let closing = false
async function handleAppCloseRequested(event: CloseRequestedEvent) {
  event.preventDefault()
  if (closing) return
  if (useAppStore.getState().storageMigrating) {
    await invoke('cancel_app_close').catch(console.error)
    return
  }
  closing = true
  const previousInert = document.body.inert
  document.body.inert = true
  try {
    await Promise.all([windowUiStateReady, recentBooksReady])
    await invoke('persist_app_close_state', { closeState: await collectAppCloseState() })
  } catch (error) {
    document.body.inert = previousInert
    console.error(error)
    await invoke('cancel_app_close').catch(console.error)
    closing = false
  }
}

async function start() {
  await getCurrentWebviewWindow().onCloseRequested(handleAppCloseRequested)
  await windowUiStateReady

  await restoreBookAfterReload().catch(console.error)

  createRoot(appRoot).render(<FlowReader />)
}

void start()
