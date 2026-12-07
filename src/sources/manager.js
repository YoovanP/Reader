import { SOURCE_PROVIDERS } from './providers.js';

export class SourceManager {
  static get Providers() {
    return SOURCE_PROVIDERS;
  }

  static getSearchUrl(providerId, query) {
    const provider = SOURCE_PROVIDERS.find((candidate) => candidate.id === providerId);
    if (!provider) return null;

    const identifier = this.detectIdentifier(query);
    if (
      identifier
      && provider.directUrl
      && provider.directIdentifiers?.includes(identifier.type)
    ) {
      return provider.directUrl.replace('{id}', identifier.value);
    }

    return provider.url.replace('{query}', encodeURIComponent(query));
  }

  /**
   * Detects if a query is a specific identifier like ISBN, MD5, or Gutenberg ID.
   */
  static detectIdentifier(query) {
    const q = query.trim();
    
    // MD5 (32 hex characters)
    if (/^[a-fA-F0-9]{32}$/.test(q)) {
      return { type: 'md5', value: q.toLowerCase() };
    }

    // ISBN-13 (13 digits, sometimes with hyphens)
    const isbn13 = q.replace(/-/g, '');
    if (/^\d{13}$/.test(isbn13)) {
      return { type: 'isbn', value: isbn13 };
    }

    // ISBN-10 (10 digits or 9 digits + X)
    if (/^\d{9}[\dXx]$/.test(q.replace(/-/g, ''))) {
      return { type: 'isbn', value: q.replace(/-/g, '') };
    }

    // Gutenberg IDs are deliberately explicit so numeric book titles such as
    // "1984" still behave like normal searches.
    const gutenberg = q.match(/^(?:gutenberg|pg)\s*[:#-]?\s*(\d{1,6})$/i);
    if (gutenberg) {
      return { type: 'gutenberg', value: gutenberg[1] };
    }

    return null;
  }

  /**
   * Attempts to fetch a file from a direct URL.
   * This handles CORS by providing a warning if it fails.
   */
  static async fetchFromUrl(url) {
    const remoteFile = await this.fetchBookFromUrl(url);
    return remoteFile.arrayBuffer;
  }

  static async fetchBookFromUrl(url) {
    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch (_error) {
      throw new Error('Enter a valid HTTP or HTTPS URL.');
    }

    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
      throw new Error('Only HTTP and HTTPS book URLs are supported.');
    }

    try {
      const response = await fetch(parsedUrl.href);
      if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);

      const contentLength = Number(response.headers.get('content-length'));
      if (Number.isFinite(contentLength) && contentLength > 100 * 1024 * 1024) {
        throw new Error('This remote file is larger than the 100 MB safety limit.');
      }
      const arrayBuffer = await response.arrayBuffer();
      const contentType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      const contentDisposition = response.headers.get('content-disposition') || '';
      const encodedName = contentDisposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
      const quotedName = contentDisposition.match(/filename="([^"]+)"/i)?.[1];
      const pathName = parsedUrl.pathname.split('/').pop() || '';
      let fileName = encodedName || quotedName || pathName || 'downloaded-book';
      try {
        fileName = decodeURIComponent(fileName);
      } catch (_error) {
        // Keep the undecoded server-provided name when it contains malformed escapes.
      }

      if (!/\.[a-z0-9]{1,8}$/i.test(fileName)) {
        const extensionByType = {
          'application/epub+zip': '.epub',
          'application/pdf': '.pdf',
          'text/html': '.html',
          'application/xhtml+xml': '.html',
          'text/plain': '.txt',
        };
        fileName += extensionByType[contentType] || '';
      }

      return { arrayBuffer, contentType, fileName };
    } catch (error) {
      console.error('Fetch from URL failed:', error);
      if (error.message?.includes('100 MB safety limit')) {
        throw error;
      }
      throw new Error('Could not fetch file directly. This is likely due to CORS restrictions on the source site.');
    }
  }
}
