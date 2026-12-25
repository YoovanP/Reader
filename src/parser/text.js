import { escapeHTML, plainTextToHTML, sanitizeHTML } from '../utils/html.js';
import { PARSER_ERRORS, parserError } from './errors.js';

const INLINE_PATTERN = /(\*\*[^*\n]+?\*\*|\*[^*\n]+?\*|`[^`\n]+`)/g;

/**
 * Applies Markdown inline emphasis and code, escaping every text segment so
 * that `2 * 3 * 4` or `snake_case_name` never become emphasis and no raw
 * markup from the file reaches the reader.
 */
function renderInline(text) {
  return text
    .split(INLINE_PATTERN)
    .map((segment, index) => {
      if (index % 2 === 0) {
        return escapeHTML(segment);
      }
      if (segment.startsWith('**')) {
        return `<strong>${escapeHTML(segment.slice(2, -2))}</strong>`;
      }
      if (segment.startsWith('`')) {
        return `<code>${escapeHTML(segment.slice(1, -1))}</code>`;
      }
      return `<em>${escapeHTML(segment.slice(1, -1))}</em>`;
    })
    .join('');
}

function cleanBinaryLikeText(raw) {
  return raw
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, ' ')
    .replace(/\r\n/g, '\n')
    .replace(/[\t ]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeBuffer(arrayBuffer) {
  const decoders = ['utf-8', 'utf-16le', 'windows-1252'];
  let best = '';
  let lowestReplacementCount = Number.POSITIVE_INFINITY;

  for (const encoding of decoders) {
    try {
      const text = new TextDecoder(encoding, { fatal: false }).decode(arrayBuffer);
      const replacementCount = (text.match(/\uFFFD/g) || []).length;
      if (replacementCount < lowestReplacementCount) {
        lowestReplacementCount = replacementCount;
        best = text;
      }
      if (replacementCount === 0) {
        return text;
      }
    } catch (_) {
      // Ignore decoder errors and continue trying alternatives.
    }
  }

  return best;
}

function markdownToHtml(md) {
  return md
    .split('\n')
    .map((line) => {
      const heading = /^(#{1,3})\s+(.+?)\s*$/.exec(line);
      if (heading) {
        const level = heading[1].length;
        return `<h${level}>${renderInline(heading[2])}</h${level}>`;
      }
      return renderInline(line);
    })
    .join('\n')
    .replace(/\n\n+/g, '</p><p>')
    .replace(/\n/g, '<br>');
}

/**
 * Wraps Markdown-rendered content in paragraphs without nesting block
 * elements (headings) inside `<p>`, which results in unclosable markup.
 */
function wrapParagraphs(htmlLike) {
  const content = htmlLike.trim();
  if (!content) {
    return '<p></p>';
  }
  if (
    /<(?:h[1-6]|pre|blockquote|ul|ol|dl|table|div|figure)\b/i.test(content.replace(/<\/p>/g, ''))
  ) {
    return content;
  }
  return `<p>${content}</p>`;
}

/**
 * True when rendered content carries no visible text. Markdown that renders
 * only whitespace, empty paragraphs, or empty headings is not readable, and
 * `<p></p>` must not pass as a chapter. Indentation survives Markdown
 * rendering, and `&nbsp;` decodes to a non-breaking space that `trim()` does
 * not remove, so both are treated as blank.
 */
function hasReadableText(content) {
  const text = String(content ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/\s/g, '');
  return text.length > 0;
}

function splitTextChapters(text, titlePrefix = 'Section') {
  const byHeading = text.split(/\n(?=#\s|CHAPTER\s+\d+|Chapter\s+\d+)/g).filter(Boolean);
  if (byHeading.length > 1) {
    return byHeading.map((chunk, idx) => {
      const content = wrapParagraphs(markdownToHtml(chunk));
      return {
        title: `${titlePrefix} ${idx + 1}`,
        content,
        originalContent: content,
      };
    });
  }

  const approxChunkSize = 12000;
  const chunks = [];
  for (let start = 0; start < text.length; start += approxChunkSize) {
    chunks.push(text.slice(start, start + approxChunkSize));
  }

  return chunks.map((chunk, idx) => {
    const paragraphs = plainTextToHTML(chunk);

    return {
      title: `${titlePrefix} ${idx + 1}`,
      content: paragraphs || `<p>${escapeHTML(chunk)}</p>`,
      originalContent: paragraphs || `<p>${escapeHTML(chunk)}</p>`,
    };
  });
}

function rtfToText(text) {
  return text
    .replace(/\\par[d]?/g, '\n')
    .replace(/\\'[0-9a-fA-F]{2}/g, '')
    .replace(/\\[a-z]+-?\d* ?/g, '')
    .replace(/[{}]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function fileBaseName(name) {
  const leaf =
    String(name || '')
      .split(/[\\/]/)
      .pop() || '';
  return leaf
    .replace(/\.[^.]+$/, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * A successful import must return at least one readable chapter; an empty
 * document is reported with a stable code instead of a blank reader.
 */
function requireChapters(result, name = '') {
  const chapters = (result?.chapters || []).filter((chapter) => chapter?.content?.trim());
  if (!chapters.length) {
    throw parserError(
      PARSER_ERRORS.EMPTY_CONTENT,
      `${name || 'This file'} has no readable text to display.`,
    );
  }
  return { ...result, chapters };
}

/**
 * Removes the document-level `<head>` region (the title in particular) when
 * the file is a full document with a body; only the body is read. Markup
 * without a body is treated as a fragment and left untouched.
 */
function documentBodySource(raw) {
  const bodyMatch = /<body\b[^>]*>/i.exec(raw);
  return bodyMatch ? raw.slice(bodyMatch.index) : raw;
}

function parseHTMLDocument(raw, name) {
  const safe = sanitizeHTML(documentBodySource(raw));
  const text = safe
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) {
    throw parserError(
      PARSER_ERRORS.EMPTY_CONTENT,
      `${name || 'This HTML file'} has no readable text to display.`,
    );
  }

  const heading = /<h[1-6][^>]*>([^<]+)<\/h[1-6]>/i.exec(safe)?.[1]?.replace(/\s+/g, ' ').trim();
  const title = cleanBinaryLikeText(heading || '') || fileBaseName(name) || 'Document';

  return {
    chapters: [{ title, content: safe, originalContent: safe }],
    toc: [],
  };
}

export async function parseTextFormats(arrayBuffer, fileName) {
  if (!(arrayBuffer instanceof ArrayBuffer) && !ArrayBuffer.isView(arrayBuffer)) {
    throw parserError(PARSER_ERRORS.INVALID_FILE, 'This file could not be read as text.');
  }

  const name = typeof fileName === 'string' ? fileName : '';
  const ext = name.split('.').pop()?.toLowerCase() || '';
  if (['mobi', 'azw', 'azw3', 'fb2'].includes(ext)) {
    throw parserError(
      PARSER_ERRORS.INVALID_FILE,
      `The .${ext} format is not supported yet. Convert this book to EPUB or PDF, then import it again.`,
    );
  }

  const raw = decodeBuffer(arrayBuffer);
  const cleaned = cleanBinaryLikeText(raw);

  if (['txt', 'log', 'csv', 'json', 'ini', 'yaml', 'yml'].includes(ext)) {
    if (!cleaned) {
      throw parserError(
        PARSER_ERRORS.EMPTY_CONTENT,
        `${name || 'This file'} has no readable text to display.`,
      );
    }
    return requireChapters({ chapters: splitTextChapters(cleaned, 'Part'), toc: [] }, name);
  }

  if (['md', 'markdown'].includes(ext)) {
    const mdChunks = raw.split(/\n(?=#\s|##\s|###\s|CHAPTER\s+\d+|Chapter\s+\d+)/g).filter(Boolean);
    const chapters = (mdChunks.length ? mdChunks : [raw])
      .map((chunk, idx) => {
        const html = wrapParagraphs(markdownToHtml(chunk));
        return {
          title: `Section ${idx + 1}`,
          content: html,
          originalContent: html,
        };
      })
      .filter((chapter) => hasReadableText(chapter.content));
    // A file of blank lines, or headings with no text under them, is empty.
    return requireChapters({ chapters, toc: [] }, name);
  }

  if (['html', 'htm', 'xml', 'xhtml'].includes(ext)) {
    return parseHTMLDocument(raw, name);
  }

  if (ext === 'rtf') {
    const text = rtfToText(raw);
    return requireChapters({ chapters: splitTextChapters(text, 'RTF Chapter'), toc: [] }, name);
  }

  return requireChapters({ chapters: splitTextChapters(cleaned || raw, 'Chapter'), toc: [] }, name);
}
