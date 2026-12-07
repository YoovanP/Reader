import { escapeHTML, plainTextToHTML, sanitizeHTML } from '../utils/html.js';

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
  const escaped = escapeHTML(md);
  return escaped
    .replace(/^###\s+(.+)$/gm, '<h3>$1</h3>')
    .replace(/^##\s+(.+)$/gm, '<h2>$1</h2>')
    .replace(/^#\s+(.+)$/gm, '<h1>$1</h1>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g, '<em>$1</em>')
    .replace(/`(.+?)`/g, '<code>$1</code>')
    .replace(/\n\n+/g, '</p><p>')
    .replace(/\n/g, '<br>');
}

function wrapParagraphs(htmlLike) {
  const content = htmlLike.trim();
  if (!content) {
    return '<p></p>';
  }
  return `<p>${content}</p>`;
}

function splitTextChapters(text, titlePrefix = 'Section') {
  const byHeading = text.split(/\n(?=#\s|CHAPTER\s+\d+|Chapter\s+\d+)/g).filter(Boolean);
  if (byHeading.length > 1) {
    return byHeading.map((chunk, idx) => ({
      title: `${titlePrefix} ${idx + 1}`,
      content: `<p>${markdownToHtml(chunk).replace('<p>', '').replace('</p>', '')}</p>`,
      originalContent: `<p>${markdownToHtml(chunk).replace('<p>', '').replace('</p>', '')}</p>`,
    }));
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

export async function parseTextFormats(arrayBuffer, fileName) {
  const ext = fileName.split('.').pop()?.toLowerCase() || '';
  const raw = decodeBuffer(arrayBuffer);
  const cleaned = cleanBinaryLikeText(raw);

  if (['txt', 'log', 'csv', 'json', 'ini', 'yaml', 'yml'].includes(ext)) {
    return { chapters: splitTextChapters(cleaned, 'Part'), toc: [] };
  }

  if (['md', 'markdown'].includes(ext)) {
    const mdChunks = raw.split(/\n(?=#\s|##\s|###\s|CHAPTER\s+\d+|Chapter\s+\d+)/g).filter(Boolean);
    const chapters = (mdChunks.length ? mdChunks : [raw]).map((chunk, idx) => {
      const html = wrapParagraphs(markdownToHtml(chunk));
      return {
        title: `Section ${idx + 1}`,
        content: html,
        originalContent: html,
      };
    });
    return { chapters, toc: [] };
  }

  if (['html', 'htm', 'xml', 'xhtml'].includes(ext)) {
    const safe = sanitizeHTML(raw);
    const chapters = splitTextChapters(safe.replace(/<[^>]+>/g, ' '), 'Document').map((chapter) => ({
      ...chapter,
      content: safe,
      originalContent: safe,
    }));
    return { chapters: chapters.length ? [chapters[0]] : [], toc: [] };
  }

  if (ext === 'rtf') {
    const text = rtfToText(raw);
    return { chapters: splitTextChapters(text, 'RTF Chapter'), toc: [] };
  }

  return { chapters: splitTextChapters(cleaned || raw || 'Unsupported file content.', 'Chapter'), toc: [] };
}
