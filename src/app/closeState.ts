import { reader } from '@/models/reader'
import { flushNativeSettings } from '@/settings/sync'
import { snapshotWindowUiState } from '@/state'
import { db } from '@/storage/client'

export async function collectAppCloseState() {
  await flushNativeSettings()
  const bookCheckpoints = await reader.collectAppCloseBookCheckpoints()
  return { bookCheckpoints, recentBookIds: db.recentBooks.peek(), window: snapshotWindowUiState() }
}
