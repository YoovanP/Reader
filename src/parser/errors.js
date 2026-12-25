/**
 * Stable parser error codes shared by the file importers. Callers switch on
 * `error.code`; `error.message` stays human-readable and actionable.
 */
export const PARSER_ERRORS = Object.freeze({
  /** A required parser library (PDF.js, JSZip, epub.js) is not available. */
  LIBRARY_UNAVAILABLE: 'parser/library-unavailable',
  /** The input cannot be read as the claimed format. */
  INVALID_FILE: 'parser/invalid-file',
  /** The input is readable but produced no readable text. */
  EMPTY_CONTENT: 'parser/empty-content',
});

/**
 * Builds an `Error` carrying a stable parser `code`. When `cause` is given,
 * its message is appended so the actionable detail is not lost.
 */
export function parserError(code, message, cause) {
  const causeMessage =
    typeof cause?.message === 'string' ? cause.message.trim().replace(/\.\s*$/, '') : '';
  const detail =
    causeMessage && !message.includes(causeMessage) ? `${message} (${causeMessage})` : message;
  const error = new Error(detail);
  error.name = 'ParserError';
  error.code = code;
  if (cause !== undefined) {
    error.cause = cause;
  }
  return error;
}

/**
 * True when the value already carries a stable code from the import layer.
 */
export function isParserError(error) {
  return typeof error?.code === 'string' && error.code.startsWith('parser/');
}
