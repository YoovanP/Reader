import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * W1-I Search Books hub: catalog search and custom OPDS sources through the
 * injected SourceManager. jsdom is imported statically so the UI module and
 * this harness share one jsdom instance. SourceManager is mocked (the manager
 * itself is covered by its own tests); here only the UI contract matters.
 */

const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');

vi.mock('../../src/sources/manager.js', () => ({
  SourceManager: class {
    static get Providers() {
      return [];
    }

    static getSearchUrl() {
      return null;
    }
  },
}));

let dom = null;
// Explicit jsdom handles; the globals below are only a load-time bootstrap.
let doc = null;
let win = null;

beforeEach(() => {
  vi.resetModules();
  dom = new JSDOM(html, { url: 'http://localhost/', pretendToBeVisual: true });
  win = dom.window;
  doc = win.document;
  vi.stubGlobal('window', win);
  for (const name of ['document', 'HTMLElement', 'File', 'Event', 'CustomEvent', 'KeyboardEvent']) {
    vi.stubGlobal(name, win[name]);
  }
  vi.stubGlobal('requestAnimationFrame', win.requestAnimationFrame.bind(win));
  vi.stubGlobal('cancelAnimationFrame', win.cancelAnimationFrame.bind(win));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  dom?.window.close();
  dom = null;
});

const providers = [
  { id: 'gutenberg', name: 'Project Gutenberg', description: 'PD', categories: ['PD'] },
  { id: 'standard-ebooks', name: 'Standard Ebooks', description: 'SE', categories: ['PD'] },
];

function makeManager(overrides = {}) {
  const rows = [
    {
      id: 'source-1',
      name: 'My OPDS',
      url: 'https://opds.example.org/feed',
      providerId: 'custom:source-1',
    },
  ];
  return {
    rows,
    Providers: providers,
    getSearchUrl: (id, query) => `https://example.test/${id}?q=${encodeURIComponent(query)}`,
    listCustomSources: vi.fn(() => rows.slice()),
    saveCustomSource: vi.fn((input) => ({ ...input, id: 'source-2', providerId: 'custom:source-2' })),
    deleteCustomSource: vi.fn(() => rows[0]),
    search: vi.fn(() =>
      Promise.resolve({
        providerId: 'gutenberg',
        query: 'dune',
        entries: [
          {
            id: '1',
            title: '<img src=x onerror=alert(1)>',
            authors: ['Frank Herbert'],
            url: 'https://www.gutenberg.org/ebooks/1',
            formats: {
              'application/epub+zip': 'https://example.test/dune.epub',
              'text/plain': 'javascript:alert(1)',
            },
            summary: '<b>Dune</b>',
          },
        ],
        officialUrl: 'https://www.gutenberg.org/ebooks/search/?query=dune',
      }),
    ),
    ...overrides,
  };
}

async function setup(actions = {}) {
  const upload = await import('../../src/ui/upload.js');
  return upload.init(doc.getElementById('app'), { state: { settings: {} }, actions });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** jsdom's .click() ignores aria-hidden subtrees, so dispatch like a click. */
const clickIn = (el) => el.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
const clickCard = (index = 0) =>
  clickIn(doc.querySelectorAll('#source-grid .source-card')[index]);

const statusText = () => doc.getElementById('search-status')?.textContent;

describe('ui/upload search hub', () => {
  it('searches through the injected manager and renders text-only results and HTTPS links', async () => {
    const manager = makeManager();
    const controller = await setup({ sourceManager: manager });
    controller.openHub();

    const cards = doc.querySelectorAll('#source-grid .source-card');
    expect(cards).toHaveLength(3); // two built-ins plus one custom source
    expect(doc.querySelector('#source-grid .source-custom h4').textContent).toBe('My OPDS');
    expect(doc.getElementById('search-overlay').querySelectorAll('h2')).toHaveLength(1);
    expect(statusText()).toMatch(/choose a source/);

    doc.getElementById('universal-search-input').value = 'dune';
    clickCard(0);
    await vi.waitFor(() => expect(doc.querySelector('.search-result')).not.toBeNull());

    expect(manager.search).toHaveBeenCalledWith(
      'gutenberg',
      'dune',
      expect.objectContaining({ signal: expect.any(win.AbortSignal) }),
    );
    const result = doc.querySelector('.search-result');
    expect(result.querySelector('img, b')).toBeNull();
    expect(result.querySelector('.search-result-title').textContent).toBe(
      '<img src=x onerror=alert(1)>',
    );
    expect(result.querySelector('.search-result-summary').textContent).toBe('<b>Dune</b>');
    expect([...result.querySelectorAll('.search-result-link')].map((link) => link.href)).toEqual([
      'https://example.test/dune.epub',
      'https://www.gutenberg.org/ebooks/1',
    ]);
    expect(result.querySelector('[href^="javascript:"]')).toBeNull();
    expect(doc.querySelectorAll('.search-official-link')).toHaveLength(1);
    expect(statusText()).toBe('');
    expect(doc.getElementById('search-results').hasAttribute('aria-busy')).toBe(false);
    controller.destroy();
  });

  it('creates, edits, and deletes custom sources and rejects non-HTTPS URLs', async () => {
    const manager = makeManager();
    const controller = await setup({ sourceManager: manager });
    controller.openHub();


    // Each manager render rebuilds the form, so re-query its fields.
    const field = (id) => doc.getElementById(id);
    const submit = () =>
      field('custom-source-form').dispatchEvent(
        new win.Event('submit', { bubbles: true, cancelable: true }),
      );

    // The form carries the controller's own guard too (the URL field
    // type-blocks non-https submits), so exercise it through the API.
    expect(controller.saveCustomSource({ name: 'Insecure', url: 'ftp://opds.example.org' }))
      .toBe(false);
    expect(field('custom-source-error').textContent).toMatch(/HTTPS/);
    expect(manager.saveCustomSource).not.toHaveBeenCalled();

    field('custom-source-name').value = '  New Catalog  ';
    field('custom-source-url').value = ' https://new.example.org/opds ';
    submit();
    await vi.waitFor(() => expect(manager.saveCustomSource).toHaveBeenCalled());
    expect(manager.saveCustomSource).toHaveBeenLastCalledWith({
      name: 'New Catalog',
      url: 'https://new.example.org/opds',
    });
    expect(field('custom-source-name').value).toBe('');

    clickIn(doc.querySelector('.custom-source-edit'));
    expect(field('custom-source-url').value).toBe('https://opds.example.org/feed');
    expect(field('custom-source-name').value).toBe('My OPDS');
    field('custom-source-url').value = 'https://opds.example.org/feed-2';
    submit();
    expect(manager.saveCustomSource).toHaveBeenLastCalledWith({
      name: 'My OPDS',
      url: 'https://opds.example.org/feed-2',
      id: 'source-1',
    });

    // Manager-side failures are shown as text and the inputs are kept.
    manager.saveCustomSource.mockImplementationOnce(() => {
      throw new Error('Custom sources cannot be saved.');
    });
    field('custom-source-name').value = 'Keep me';
    field('custom-source-url').value = 'https://keep.example.org/feed';
    submit();
    expect(field('custom-source-error').textContent).toBe('Custom sources cannot be saved.');
    expect(field('custom-source-name').value).toBe('Keep me');

    clickIn(doc.querySelector('.custom-source-delete'));
    expect(manager.deleteCustomSource).not.toHaveBeenCalled();
    doc.querySelector('#inline-confirm [data-role="confirm"]').click();
    expect(manager.deleteCustomSource).toHaveBeenCalledWith('source-1');
    controller.destroy();
  });

  it('shows empty results, readable errors, and the official catalog fallback', async () => {
    const manager = makeManager({
      search: vi
        .fn()
        .mockResolvedValueOnce({
          providerId: 'gutenberg',
          query: 'zzz',
          entries: [],
          officialUrl: 'https://www.gutenberg.org/ebooks/search/?query=zzz',
        })
        .mockRejectedValueOnce(
          Object.assign(new Error('The catalog did not allow this browser request.'), {
            code: 'CORS',
          }),
        ),
    });
    const controller = await setup({ sourceManager: manager });
    controller.openHub();
    doc.getElementById('universal-search-input').value = 'zzz';

    clickCard(0);
    await vi.waitFor(() => expect(doc.querySelector('.search-empty')).not.toBeNull());
    expect(doc.querySelector('.search-empty').textContent).toContain('No results for "zzz"');
    expect(doc.querySelector('.search-official-link').getAttribute('href')).toBe(
      'https://www.gutenberg.org/ebooks/search/?query=zzz',
    );

    clickCard(1);
    await vi.waitFor(() =>
      expect(statusText()).toBe('The catalog did not allow this browser request.'),
    );
    expect(doc.querySelector('.search-official-link').href).toBe('https://example.test/standard-ebooks?q=zzz');
    expect(doc.getElementById('search-overlay').classList.contains('visible')).toBe(true);
    controller.destroy();
  });

  it('aborts superseded searches and drops late results after close or destroy', async () => {
    const pending = [];
    const manager = makeManager({
      search: vi.fn(
        (id, query, options) =>
          new Promise((resolve, reject) => {
            pending.push({ resolve, options });
            options.signal.addEventListener('abort', () =>
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
          }),
      ),
    });
    const controller = await setup({ sourceManager: manager });
    controller.openHub();
    doc.getElementById('universal-search-input').value = 'first';
    clickCard(0);
    await settle();
    doc.getElementById('universal-search-input').value = 'second';
    clickCard(0);
    await settle();

    expect(manager.search).toHaveBeenCalledTimes(2);
    expect(pending[0].options.signal.aborted).toBe(true);
    pending[1].resolve({
      entries: [{ id: '2', title: 'Second', authors: [], url: '', formats: {} }],
      officialUrl: '',
    });
    await settle();
    expect(doc.querySelector('.search-result-title').textContent).toBe('Second');

    // Closing the overlay aborts the open request and drops its result.
    clickCard(0);
    await settle();
    expect(pending[2].options.signal.aborted).toBe(false);
    controller.closeHub();
    expect(pending[2].options.signal.aborted).toBe(true);
    pending[2].resolve({
      entries: [{ id: '3', title: 'Stale', authors: [], url: '', formats: {} }],
      officialUrl: '',
    });
    await settle();
    expect(doc.body.textContent).not.toContain('Stale');

    // destroy() aborts too.
    controller.openHub();
    clickCard(0);
    await settle();
    controller.destroy();
    expect(pending[3].options.signal.aborted).toBe(true);
  });

  it('keeps the official catalog link-out when the manager has no search', async () => {
    const open = vi.spyOn(win, 'open').mockImplementation(() => null);
    const controller = await setup({
      sourceManager: { Providers: providers, getSearchUrl: () => 'https://example.test/search' },
    });
    controller.openHub();
    expect(doc.getElementById('custom-sources')).toBeNull();

    clickCard(0);
    expect(open).toHaveBeenCalledWith(
      'https://example.test/search',
      '_blank',
      'noopener,noreferrer',
    );
    expect(doc.getElementById('search-results').classList.contains('hidden')).toBe(true);
    controller.destroy();
    open.mockRestore();
  });
});
