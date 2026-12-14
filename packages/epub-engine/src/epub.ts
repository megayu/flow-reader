import type { BookOptions } from './book'
import Book from './book'
import type { Book as PublicBook } from './public-rendition'

function ePub(url: string, options?: BookOptions): PublicBook {
  return new Book(url, options)
}

export default ePub
