import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const moduleSource = await readFile(new URL('../src/utils/html.js', import.meta.url), 'utf8');
const moduleUrl = `data:text/javascript;base64,${Buffer.from(moduleSource).toString('base64')}`;
const {
  escapeHTML,
  isSafeURL,
  plainTextToHTML,
  sanitizeURL,
} = await import(moduleUrl);

test('escapeHTML encodes all HTML-significant characters', () => {
  assert.equal(
    escapeHTML(`<p class="x">Tom & Jerry's</p>`),
    '&lt;p class=&quot;x&quot;&gt;Tom &amp; Jerry&#39;s&lt;/p&gt;',
  );
  assert.equal(escapeHTML(null), '');
});

test('plainTextToHTML creates escaped paragraphs and preserves soft line breaks', () => {
  assert.equal(
    plainTextToHTML(' First <line>\r\nsecond & line\r\n\r\nFinal '),
    '<p>First &lt;line&gt;<br>second &amp; line</p><p>Final</p>',
  );
  assert.equal(plainTextToHTML('  \n\n '), '<p></p>');
});

test('sanitizeURL accepts reader links but rejects active schemes', () => {
  assert.equal(sanitizeURL('../Text/chapter-2.xhtml#part'), '../Text/chapter-2.xhtml#part');
  assert.equal(sanitizeURL('#footnote-1'), '#footnote-1');
  assert.equal(sanitizeURL('https://example.com/book'), 'https://example.com/book');
  assert.equal(sanitizeURL('mailto:reader@example.com'), 'mailto:reader@example.com');
  assert.equal(sanitizeURL('JaVa\nScRiPt:alert(1)'), null);
  assert.equal(sanitizeURL('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(sanitizeURL('file:///etc/passwd'), null);
});

test('sanitizeURL applies a separate strict image policy', () => {
  const imagePolicy = {
    kind: 'image',
    allowRelative: false,
    allowFragment: false,
    allowRemote: false,
    allowBlob: true,
    allowDataImage: true,
  };

  assert.equal(sanitizeURL('blob:https://reader.test/123', imagePolicy), 'blob:https://reader.test/123');
  assert.equal(sanitizeURL('data:image/png;base64,iVBORw0KGgo=', imagePolicy), 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(sanitizeURL('data:image/svg+xml,<svg onload=alert(1)>', imagePolicy), null);
  assert.equal(sanitizeURL('https://tracker.example/pixel.gif', imagePolicy), null);
  assert.equal(sanitizeURL('../Images/cover.jpg', imagePolicy), null);
  assert.equal(isSafeURL('javascript:alert(1)', imagePolicy), false);
});

test('protocol-relative URLs respect the remote-resource policy', () => {
  assert.equal(sanitizeURL('//example.com/book'), '//example.com/book');
  assert.equal(sanitizeURL('\\\\example.com\\pixel', { allowRemote: false }), null);
});
