/**
 * Built-in book source providers for ReadRot.
 *
 * Gutendex and Standard Ebooks OPDS supply catalog data when available.
 * The links also let readers browse the official public collections directly.
 *
 * Provider shape:
 * { id, name, url, categories, description, color, directUrl?, directIdentifiers?, kind, catalogUrl? }
 */
export const SOURCE_PROVIDERS = [
  {
    id: 'gutenberg',
    name: 'Project Gutenberg',
    url: 'https://www.gutenberg.org/ebooks/search/?query={query}',
    categories: ['Public Domain', 'Books', 'EPUB'],
    description:
      'Free public-domain ebooks from Project Gutenberg, searched through the Gutendex catalog.',
    color: '#6ec8c8',
    directUrl: 'https://www.gutenberg.org/ebooks/{id}',
    directIdentifiers: ['gutenberg'],
    kind: 'gutendex',
    catalogUrl: 'https://gutendex.com/books/?search={query}',
  },
  {
    id: 'standard-ebooks',
    name: 'Standard Ebooks',
    url: 'https://standardebooks.org/ebooks?query={query}',
    categories: ['Public Domain', 'Books', 'EPUB'],
    description: 'Carefully proofread public-domain ebook editions from Standard Ebooks.',
    color: '#6ea7c8',
    kind: 'standard-ebooks',
    catalogUrl: 'https://standardebooks.org/feeds/opds',
  },
];
