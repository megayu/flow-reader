# Flow Reader EPUB Engine

Flow Reader maintains `@flow/epub-engine` as an independent TypeScript fork of FuturePress's **epub.js**. The engine supports horizontal and vertical text, right-to-left page progression, fixed layouts, and continuous scrolling. See [public-rendition.ts](./src/public-rendition.ts) for the application-facing API and [license](./license) for the original copyright notice and BSD-2-Clause license.

## Opening a book

The native resource layer reads packed and unpacked EPUBs and exposes the OPF file and publication resources through URLs. The application can pass the container root URL and candidate image paths as `containerRootUrl` and `imageCandidates`. The engine parses the OPF, builds the spine, and resolves resource references in each section.

```ts
import { Book } from '@flow/epub-engine'

const book = new Book(opfUrl)
await book.opened
const rendition = await book.renderTo(host, { width, height })
const operation = rendition.session.display(target)
const snapshot = await operation.finished
```

The application can display content as soon as `book.opened` resolves. Handle the table of contents separately through `book.ready` so a broken NAV or NCX document cannot block reading. Calling `renderTo` again destroys the previous rendering session.

## Reader operations and snapshots

The application measures the container, selects reading styles, and saves progress. Use `session.setBeforeLayout` to register a styling callback and its style signature. Call `session.resize` when the container changes size. The engine manages iframes, pagination, cross-section spreads, location tracking, and annotation rendering.

[ReaderSession](./src/reader-session.ts) queues `display`, `next`, `prev`, `restoreSpread`, `resize`, and `refreshSection` together. A new jump can supersede an earlier destination. The queue still applies pending size changes and edits in order.

Await `operation.finished` to get the result after rendering, asynchronous hooks, and location calculation finish.

- On success, the promise resolves to a read-only `ReaderSnapshot` containing `requestId`, `location`, `layout`, `pagination`, `visibleSectionIndexes`, and an optional `spread`.
- If a later request supersedes the operation or the session closes, the promise resolves to `undefined`. Skip the update in this case.
- If the current operation fails, the promise rejects. Later operations can still run.

Check that the rendition is still active and the request ID matches before updating the UI and saving progress from the same snapshot. Treat `relocated` as a notification to avoid committing the result twice.

For reflowable spreads, `snapshot.spread` records the section and page indexes of the physical left and right pages, along with a restoration anchor. At a section boundary, the engine chooses the terminal page in reading order and sets `exact` to `false`. The application adds a storage version and style signature when saving the spread.

## Section documents and resources

Concurrent calls to `load()` on the same section share one request. The document becomes available once the content hooks finish. Use `ensureDocument()` to reuse a document edited in place. Use `loadNoteDocument()` to prepare a separate document for notes without changing the reading view.

After an in-place edit, clear application caches such as search results. Call `section.invalidateRender()` to keep the active document available while forcing the next full render to load the updated content. Then call `session.refreshSection(section)` to update the current layout and location.

Each book has a [SectionCache](./src/section-cache.ts) that evicts the least recently used documents first. When the cache exceeds 48 sections or 32 MiB, it checks again after five seconds. If still over budget, it evicts eligible documents until at most 32 sections and 16 MiB remain. The byte count comes from available source text and does not measure DOM heap usage.

Call `book.updateResourceActivity(foreground, Date.now())` when a tab enters or leaves the foreground. After more than 60 seconds in the background, the cache targets four sections. These limits are soft because eviction skips sections that are loading, mounted, or at either end of the current reading range. Use `onSectionEvicted` to clear related application caches.

If closing a tab requires asynchronous cleanup, call `book.beginClose()` first to stop cache timers and prevent new image requests. Finally, call `book.destroy()` to close the rendering session and release views, sections, and resources.

## Verification

From the repository root, preview the checks with `pnpm verify --plan`, then run `pnpm verify`. Use `pnpm check:epub-engine` for the engine tests and type checks, or `pnpm --filter @flow/epub-engine typecheck` for type checking alone. For layout, iframe, or lifecycle changes, follow the repository guidelines to verify the relevant browser scenarios and the compiled client.
