import { escapeHTML } from '../utils/html.js';
import {
  clearLibraryItems,
  deleteLibraryItem,
  getLibraryItem,
  getLibraryItems,
  updateLibraryProgress as patchLibraryProgress,
} from '../utils/library.js';
import { findElement, listen, queryRoot, viewOf } from './dom.js';
import { hideOverlay, showOverlay } from './overlay.js';
import { confirmInline } from './inline-confirm.js';

function formatBytes(bytes = 0) {
  if (!bytes) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let size = bytes;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size.toFixed(size >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function formatLibraryDate(value) {
  if (!value) return 'Never opened';
  return new Date(value).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function getLibraryProgressLabel(item) {
  const chapter = Number.isInteger(item.chapter) ? item.chapter + 1 : 1;
  return `Ch. ${chapter}`;
}

/**
 * History overlay controller.
 *
 * Sibling dependencies may be injected; the app-facing hooks are:
 * - getHistory() / removeHistory(id) / clearHistory() persistence overrides
 *   (defaults to the shared library CRUD)
 * - updateProgress(id, patch) persistence override
 * - openFile(file, options) and openPastedText(text, title, options) to resume
 *   (default: publish `readrot:resume-file` / `readrot:resume-paste` events)
 * - readProgress() -> { chapter, scrollTop, rsvpIndex } for the visible reader
 * - onHistoryChange(), onStatus(text) for the app shell
 */
export function init(rootEl, context = {}) {
  const { state = {}, actions = {} } = context || {};
  const stateRef = state && typeof state === 'object' ? state : {};
  const root = queryRoot(rootEl);
  const win = viewOf(rootEl) || (typeof window === 'undefined' ? null : window);
  const doc = root?.ownerDocument || (typeof document === 'undefined' ? null : document);
  const disposers = [];

  const byId = (id) => findElement(root, id);
  const on = (target, type, handler, options) => disposers.push(listen(target, type, handler, options));
  const settings = () => stateRef.settings || {};

  let progressTimer = null;
  let suppressDepth = 0;
  let disposed = false;
  let pendingConfirm = null;
  const suppressed = () => suppressDepth > 0;

  const overlay = byId('library-overlay');
  const list = byId('library-list');
  const count = byId('library-count');
  const clearBtn = byId('clear-library-btn');
  const trigger = byId('library-trigger');

  const isEnabled = () => settings().historyEnabled !== false;
  const book = () => stateRef.book || null;
  const readerArea = () => byId('reader-area');

  const emit = (name, detail) => {
    try {
      doc?.dispatchEvent?.(new win.CustomEvent(name, { detail }));
    } catch (_error) {
      // Non-browser hosts do not dispatch DOM events.
    }
  };

  const listItems = () => (typeof actions.getHistory === 'function'
    ? actions.getHistory()
    : getLibraryItems());

  const removeItem = (id) => (typeof actions.removeHistory === 'function'
    ? actions.removeHistory(id)
    : deleteLibraryItem(id));

  const clearItems = () => (typeof actions.clearHistory === 'function'
    ? actions.clearHistory()
    : clearLibraryItems());

  const getItem = (id) => (typeof actions.getLibraryItem === 'function'
    ? actions.getLibraryItem(id)
    : getLibraryItem(id));

  const persistPatch = (id, patch) => (typeof actions.updateProgress === 'function'
    ? actions.updateProgress(id, patch)
    : patchLibraryProgress(id, patch));

  const readProgress = () => {
    if (typeof actions.readProgress === 'function') {
      return actions.readProgress() || {};
    }
    return {
      chapter: stateRef.currentChapter || 0,
      scrollTop: readerArea()?.scrollTop || 0,
      rsvpIndex: stateRef.rsvp?.index || 0,
    };
  };

  const setCount = (items) => {
    if (count) {
      count.textContent = `${items.length} item${items.length === 1 ? '' : 's'}`;
    }
  };

  const setEmpty = (message) => {
    if (!list) {
      return;
    }
    list.innerHTML = '';
    const empty = doc.createElement('div');
    empty.className = 'empty-library';
    empty.textContent = message;
    list.appendChild(empty);
  };

  // --- rendering ------------------------------------------------------------
  async function renderLibrary() {
    if (!list || !count) return;

    let items;
    try {
      items = (await listItems()) || [];
    } catch (error) {
      console.error('Failed to read History.', error);
      setEmpty('Could not open History.');
      count.textContent = '0 items';
      return;
    }

    setCount(items);
    if (!items.length) {
      setEmpty('Your History is empty.');
      return;
    }

    list.innerHTML = '';
    items.forEach((item) => {
      const row = doc.createElement('div');
      row.className = 'library-item';
      row.dataset.id = item.id;

      const badge = item.kind === 'paste'
        ? 'Pasted Text'
        : (item.fileName || '').split('.').pop()?.toUpperCase() || 'File';
      const detail = item.kind === 'paste'
        ? `${(item.textLength || 0).toLocaleString()} chars`
        : formatBytes(item.size);

      // Only pre-escaped text is interpolated; the title is set as a text node.
      row.innerHTML = `
        <div class="library-item-main">
          <div class="library-item-title"></div>
          <div class="library-item-meta">
            <span class="library-badge">${escapeHTML(badge)}</span>
            <span>${escapeHTML(detail)}</span>
            <span>${escapeHTML(getLibraryProgressLabel(item))}</span>
            <span>${escapeHTML(formatLibraryDate(item.lastReadAt))}</span>
          </div>
        </div>
        <div class="library-item-actions">
          <button class="library-open" type="button">Open</button>
          <button class="library-delete" type="button">Delete</button>
        </div>
      `;
      row.querySelector('.library-item-title').textContent = item.title || item.fileName || 'Untitled';
      row.querySelector('.library-open').addEventListener('click', () => {
        openItem(item.id);
      });
      row.querySelector('.library-delete').addEventListener('click', (event) => {
        removeItemInline(item, event.currentTarget);
      });
      row.addEventListener('dblclick', (event) => {
        if (!event.target.closest('button')) {
          openItem(item.id);
        }
      });
      list.appendChild(row);
    });
  }

  // --- destructive actions use an inline confirmation, never window.confirm --
  const cancelPendingConfirm = () => {
    pendingConfirm?.cancel?.();
    pendingConfirm = null;
  };

  const removeItemInline = (item, anchor) => {
    cancelPendingConfirm();
    pendingConfirm = confirmInline({
      doc,
      focusTarget: anchor,
      message: `Delete "${item.title || item.fileName || 'Untitled'}" from History?`,
      confirmLabel: 'Delete',
      cancelLabel: 'Keep',
      onCancel: () => {
        pendingConfirm = null;
      },
      onConfirm: async () => {
        pendingConfirm = null;
        try {
          await removeItem(item.id);
          actions.onHistoryChange?.();
          await renderLibrary();
        } catch (error) {
          console.error('Failed to delete History item.', error);
          actions.onStatus?.('Could not delete this History item.');
        }
      },
    });
  };

  const clearInline = () => {
    if (!clearBtn) {
      return;
    }
    cancelPendingConfirm();
    pendingConfirm = confirmInline({
      doc,
      focusTarget: clearBtn,
      message: 'Clear all locally stored History items?',
      confirmLabel: 'Clear All',
      cancelLabel: 'Cancel',
      onCancel: () => {
        pendingConfirm = null;
      },
      onConfirm: async () => {
        pendingConfirm = null;
        try {
          await clearItems();
          actions.onHistoryChange?.();
          await renderLibrary();
        } catch (error) {
          console.error('Failed to clear History.', error);
          actions.onStatus?.('Could not clear History.');
        }
      },
    });
  };

  // --- open / resume --------------------------------------------------------
  async function openItem(id) {
    let item = null;
    try {
      item = await getItem(id);
    } catch (error) {
      console.error('Failed to open History item.', error);
    }

    if (!item) {
      actions.onStatus?.('This History item could not be found.');
      await renderLibrary();
      return null;
    }

    if (isEnabled()) {
      hideOverlay(overlay);
    }
    // Resuming must not overwrite the stored progress with an empty reader.
    suppressDepth += 1;

    try {
      if (item.kind === 'paste') {
        if (typeof item.textContent !== 'string') {
          throw new Error('The saved pasted-text payload is missing.');
        }
        if (typeof actions.openPastedText === 'function') {
          await actions.openPastedText(item.textContent, item.title || 'Pasted Text', { libraryItem: item });
        } else {
          emit('readrot:resume-paste', { item });
        }
      } else {
        if (!(item.blob instanceof win.Blob)) {
          throw new Error('The saved file payload is missing.');
        }
        const file = new win.File([item.blob], item.fileName || item.title || 'book', {
          type: item.mimeType || 'application/octet-stream',
          lastModified: item.lastModified || Date.now(),
        });
        if (typeof actions.openFile === 'function') {
          await actions.openFile(file, { libraryItem: item });
        } else {
          emit('readrot:resume-file', { file, item });
        }
      }
      return item;
    } catch (error) {
      console.error('Failed to open History item.', error);
      actions.onStatus?.('Could not open this History item.');
      return null;
    } finally {
      suppressDepth = Math.max(0, suppressDepth - 1);
      scheduleProgressUpdate(0);
    }
  }

  // --- progress persistence -------------------------------------------------
  async function persistProgressNow() {
    const currentBook = book();
    if (!currentBook?.libraryId || suppressed() || disposed || !isEnabled()) {
      return false;
    }
    const progress = readProgress();
    try {
      await persistPatch(currentBook.libraryId, {
        chapter: progress.chapter ?? stateRef.currentChapter ?? 0,
        scrollTop: progress.scrollTop || 0,
        rsvpIndex: progress.rsvpIndex || 0,
        lastReadAt: Date.now(),
      });
      return true;
    } catch (error) {
      console.warn('Could not update History progress:', error);
      return false;
    }
  }

  function scheduleProgressUpdate(delay = 250) {
    if (!book()?.libraryId || suppressed() || disposed || !isEnabled()) {
      return;
    }
    clearTimeout(progressTimer);
    progressTimer = setTimeout(() => {
      progressTimer = null;
      persistProgressNow();
    }, Math.max(0, Number(delay) || 0));
  }

  function flush() {
    if (progressTimer) {
      clearTimeout(progressTimer);
      progressTimer = null;
    }
    return persistProgressNow();
  }

  // --- wiring ---------------------------------------------------------------
  const open = async () => {
    if (!isEnabled()) {
      return;
    }
    await renderLibrary();
    showOverlay(overlay, byId('close-library-btn'));
  };

  const close = () => {
    cancelPendingConfirm();
    hideOverlay(overlay);
  };

  on(trigger, 'click', () => {
    open();
  });
  on(byId('close-library-btn'), 'click', close);
  on(overlay, 'click', (event) => {
    if (event.target === overlay) close();
  });
  on(clearBtn, 'click', clearInline);

  // Leaving the overlay (Escape or focus loss) cancels a pending confirmation.
  on(overlay, 'readrot:overlay-hidden', () => {
    cancelPendingConfirm();
  });

  // Keep stored progress current for the visible reader.
  on(readerArea(), 'scroll', () => scheduleProgressUpdate(300), { passive: true });
  on(doc, 'readrot:rsvp-progress', () => scheduleProgressUpdate(750));
  on(win, 'pagehide', () => {
    flush();
  });
  on(doc, 'visibilitychange', () => {
    if (doc.visibilityState === 'hidden') {
      flush();
    }
  });

  return {
    open,
    close,
    render: renderLibrary,
    /** Resolves true when the item was deleted. */
    async remove(id) {
      try {
        await removeItem(id);
        actions.onHistoryChange?.();
        await renderLibrary();
        return true;
      } catch (error) {
        console.error('Failed to delete History item.', error);
        return false;
      }
    },
    /** Inline, accessible confirmation before clearing all History. */
    async clear() {
      try {
        await clearItems();
        actions.onHistoryChange?.();
        await renderLibrary();
        return true;
      } catch (error) {
        console.error('Failed to clear History.', error);
        return false;
      }
    },
    requestClear: clearInline,
    openItem,
    scheduleProgressUpdate,
    flushProgress: flush,
    /** Hides the trigger and closes the overlay when History is disabled. */
    syncAvailability() {
      const enabled = isEnabled();
      trigger?.classList.toggle('hidden', !enabled);
      if (!enabled) {
        cancelPendingConfirm();
        hideOverlay(overlay);
      }
    },
    isSuppressed() {
      return suppressed();
    },
    /** Runs `task` without writing library progress (used while resuming). */
    async withSuppressedSave(task) {
      suppressDepth += 1;
      try {
        return await task();
      } finally {
        suppressDepth = Math.max(0, suppressDepth - 1);
      }
    },
    destroy() {
      disposed = true;
      clearTimeout(progressTimer);
      progressTimer = null;
      cancelPendingConfirm();
      disposers.splice(0).forEach((dispose) => dispose());
    },
  };
}
