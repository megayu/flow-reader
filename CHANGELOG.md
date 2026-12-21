# Changelog

## [Unreleased]

## [0.3.0] - 2026-12-21

- Added warnings when discarding edits or clearing the book cache could affect reading progress or annotations.
- Improved annotation accuracy after text edits.
- Improved TXT editing accuracy and preservation of word spacing.
- Improved language detection for dictionary lookups.
- Improved EPUB typography for paragraphs with mixed text styles.
- Improved EPUB export to better preserve edits, fonts, and covers.
- Improved handling of external EPUBs when files are moved or the cache is cleared.
- Improved performance in areas such as bookshelf filtering, TXT imports, EPUB page turns, full-text search, image browsing, dictionary lookups, etc.
- Fixed cursor movement and text selection shortcuts in input fields.
- Fixed chapter search losing track of the current match on two-page spreads.
- Fixed books reopening at the wrong passage after a window resize.
- Fixed open tabs showing outdated book details.
- Fixed reading progress sometimes being lost when quitting on macOS.
- Fixed TXT import previews not updating after encoding changes on Windows.
- Several bug fixes.
- Several minor UI improvements.

## [0.2.0] - 2026-12-07

- Added global reader typography settings, with per-book overrides and an option to restore the book's original formatting.
- Added table of contents search with a keyboard shortcut, match highlighting, and support for pinyin initials and Chinese chapter numbers.
- Added a setting to hide EPUB background images while keeping pictures in the book visible.
- Improved EPUB typography by raising the maximum font size to 50 and better preserving headings, alignment, and relative text styles.
- Improved EPUB readability across reading themes, especially on dark themes and pages with colored backgrounds or artwork.
- Improved EPUB endnote navigation by making empty return links visible and adding missing ones.
- Improved font selection by grouping installed fonts by family and preserving existing font choices.
- Improved bookshelf and dropdown searches to match punctuation when entered and allow flexible matching when omitted.
- Improved performance in areas such as loading font choices, displaying EPUB page backgrounds, handling books with many endnotes, etc.
- Improved macOS and Linux compatibility in areas such as detecting installed fonts, displaying localized font names, matching font styles, etc.
- Several bug fixes.
- Several minor UI improvements.

## [0.1.7] - 2026-11-21

- Added a setting to adjust annotation highlight opacity, with a live preview.
- Added Tarn, a dark background theme using Logseq's color palette.
- Improved EPUB text readability across reader themes by preserving original text colors and adapting black text for dark backgrounds.
- Improved performance in areas such as EPUB page turns, full-text search, large TXT imports, bookshelf filtering, etc.
- Several bug fixes.
- Several minor UI improvements.

## [0.1.6] - 2026-11-06

- Added subchapter totals to the table of contents, with a per-book toggle.
- Added automatic word count updates after text edits and improved counting for mixed-language text and emoji.
- Improved table of contents navigation by keeping parent entries visible while scrolling.
- Improved EPUB page layout for chapter illustrations, short title pages, and books with mixed fonts.
- Improved EPUBs created from TXT to make it easier to work around Duokan layout issues by customizing volume title page backgrounds and chapter illustrations.
- Improved security when opening app links and reading EPUB books.
- Improved cache cleanup by removing temporary books whose original files are missing.
- Improved performance in areas such as navigating chapters with repeated illustrations, managing memory while reading EPUBs, etc.
- Several bug fixes.
- Several minor UI improvements.

## [0.1.5] - 2026-10-09

- Added support for moving app data to a custom storage folder.
- Added error messages and retry options for book searches and search result excerpts.
- Improved EPUB compatibility in areas such as chapter display, table of contents navigation, writing direction, etc.
- Improved data protection and recovery when saving changes, importing and exporting books, deleting books, and clearing caches.
- Improved app startup performance with large libraries.
- Improved app startup compatibility on Linux.
- Several bug fixes.

## [0.1.4] - 2026-09-24

- Added folded-corner markers for highlights with personal notes and improved sidebar navigation to open the note editor.
- Added highlights for book link destinations.
- Added support for polyphonic pinyin initials in text search.
- Added EPUB 3 navigation support when splitting large chapters.
- Added suggestions for speeding up EPUB books that take a long time to open.
- Improved book typography to preserve relative text sizes and weights, and added a secondary font option.
- Improved EPUB footnote and endnote previews and navigation for varied note formats, repeated references, and missing return links.
- Improved performance in areas such as page turns, annotations, etc.
- Several bug fixes.
- Several minor UI improvements.

## [0.1.3] - 2026-09-13

- Added previews for external links in books.
- Added a shortcut to reload the current book.
- Added support for translating release notes.
- Improved TXT import recognition and formatting.
- Improved performance in areas such as search, large TXT and dictionary imports, etc.
- Improved macOS and Linux compatibility in areas such as EPUB text editing, text selection, etc.
- Several bug fixes.
- Several minor UI improvements.

## [0.1.2] - 2026-09-09

- Added support for installed system fonts on macOS and Linux.
- Added error notifications when operations fail.
- Updated interface fonts to better match your operating system.
- Improved performance, especially when importing books.
- Several minor UI improvements.

## [0.1.1] - 2026-09-05

- Fixed the chapter search shortcut activating outside the reader.
- Improved highlights spanning multiple paragraphs by excluding surrounding whitespace.
- Improved body text detection for poorly structured EPUB books.
- Improved Linux and macOS compatibility.
- Improved performance in areas such as search, page turns, tab switching, etc.
- Several minor UI improvements.

## [0.1.0] - 2026-09-02

- Initial release.
