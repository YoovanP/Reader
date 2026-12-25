import { escapeHTML } from '../utils/html.js';
import {
  clearLibraryItems,
  deleteLibraryItem,
  getLibraryItem,
  getLibraryItems,
  makeFileId,
  updateLibraryProgress as patchLibraryProgress,
} from '../utils/library.js';
import { findElement, listen, queryRoot, viewOf } from './dom.js';
import { hideOverlay, showOverlay } from './overlay.js';
import { confirmInline } from './inline-confirm.js';

const RESUME_TYPES = Object.freeze([
  {
    description: 'Book files',
    accept: {
      'application/epub+zip': ['.epub'],
      'application/pdf': ['.pdf'],
      'text/plain': ['.txt', '.md', '.markdown'],
      'text/html': ['.html', '.htm'],
    },
  },
]);
const RESUME_ACCEPT = '.pdf,.epub,.txt,.md,.markdown,.rtf,.html,.htm,.xml,.json,.log,.csv';

const uintOf = (value) => {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
};

const nameOf = (value) => (typeof value === 'string' ? value : '');

/**
 * Compares a freshly read device file with the stored record.
 * Size and last-modified must match exactly; the name is compared
 * case-insensitively because some platforms change its case on disk.
 */
export function compareBookIdentity(record = {}, candidate = {}) {
  const expectedName = nameOf(record.fileName || record.title);
  const actualName = nameOf(candidate.name);
  const expectedSize = uintOf(record.size);
  const actualSize = uintOf(candidate.size);
  const expectedModified = uintOf(record.lastModified);
  const actualModified = uintOf(candidate.lastModified);

  if (!actualName || actualSize === null || actualModified === null) {
    return 'unverifiable';
  }

  const hasCompleteIdentity = Boolean(expectedName && expectedSize !== null && expectedModified !== null);
  const storedName = hasCompleteIdentity ? expectedName : nameOf(record.fileName);
  if (
    (storedName && storedName.toLowerCase() !== actualName.toLowerCase()) ||
    (expectedSize !== null && expectedSize !== actualSize) ||
    (expectedModified !== null && expectedModified !== actualModified)
  ) {
    return 'mismatch';
  }
  if (hasCompleteIdentity) {
    return 'same';
  }

  // Older rows may carry the complete file identity only in their key.
  const candidateId = makeFileId(candidate);
  return record.id === candidateId || record.fileId === candidateId ? 'same' : 'unverifiable';
}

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
 * - fileHandleDB reads and saves device-local handles for metadata-only records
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
  let openSequence = 0;
  let cancelPicker = null;
  let pendingConfirm = null;
  const suppressed = () => suppressDepth > 0;

  const overlay = byId('library-overlay');
  const list = byId('library-list');
  const count = byId('library-count');
  const clearBtn = byId('clear-library-btn');
  const trigger = byId('library-trigger');
  const loadIndicator = byId('load-indicator');
  const feedback = doc?.createElement('p');
  if (feedback && list?.parentNode) {
    feedback.className = 'library-feedback';
    feedback.setAttribute('role', 'status');
    feedback.hidden = true;
    list.parentNode.insertBefore(feedback, list);
  }
  let pickerMessage = '';
  function setFeedback(text, notify = false) {
    if (feedback) {
      feedback.textContent = text;
      feedback.hidden = !text;
    }
    if (notify) actions.onStatus?.(text);
  }
  function showPickerMessage(text) {
    if (loadIndicator) {
      if (text || loadIndicator.textContent === pickerMessage) {
        loadIndicator.textContent = text;
        loadIndicator.classList.toggle('hidden', !text);
      }
    }
    pickerMessage = text;
    setFeedback(text);
  }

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
          ${item.kind !== 'paste' && !item.blob ? '<button class="library-relocate" type="button">Locate file…</button>' : ''}
          <button class="library-delete" type="button">Delete</button>
        </div>
      `;
      row.querySelector('.library-item-title').textContent = item.title || item.fileName || 'Untitled';
      row.querySelector('.library-open').addEventListener('click', () => {
        openItem(item.id);
      });
      row.querySelector('.library-relocate')?.addEventListener('click', () => {
        openItem(item.id, { locate: true });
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
  function pickWithInput() {
    const input = doc.createElement('input');
    input.type = 'file';
    input.accept = RESUME_ACCEPT;
    input.className = 'library-reopen-input';
    input.hidden = true;
    doc.body.appendChild(input);
    return new Promise((resolve) => {
      const finish = (file) => {
        input.remove();
        cancelPicker = null;
        resolve(file);
      };
      cancelPicker = () => finish(null);
      input.addEventListener('change', () => finish(input.files?.[0] ?? null), { once: true });
      input.addEventListener('cancel', cancelPicker, { once: true });
      input.click();
    });
  }

  async function pickFile(current) {
    if (typeof win.showOpenFilePicker === 'function') {
      try {
        const [handle] = await win.showOpenFilePicker({ id: 'readrot-resume', multiple: false, types: RESUME_TYPES });
        return handle && current() ? { file: await handle.getFile(), handle } : null;
      } catch (error) {
        if (error?.name === 'AbortError') return null;
        // The standard file input also works when native picker permission is denied.
      }
    }
    return current() ? { file: await pickWithInput() } : null;
  }

  async function fileForItem(item, locate, current) {
    const store = actions.fileHandleDB;
    const key = item.fileId || item.id;
    const title = item.title || item.fileName || 'this book';
    if (!locate && item.blob instanceof win.Blob) {
      return {
        file: new win.File([item.blob], item.fileName || title, {
          type: item.mimeType || item.blob.type || 'application/octet-stream',
          lastModified: item.lastModified ?? Date.now(),
        }),
        resume: true,
      };
    }

    let prompt = 'Locate "' + title + '" to resume this book.';
    if (!locate && store?.getHandle) {
      try {
        const record = await store.getHandle(key);
        const handle = record?.handle || record;
        let permission = await handle?.queryPermission?.({ mode: 'read' });
        if (permission === 'prompt' && current()) {
          permission = await handle.requestPermission?.({ mode: 'read' });
        }
        if (handle && current() && (permission === 'granted' || permission === undefined)) {
          const file = await handle.getFile();
          if (compareBookIdentity(item, file) === 'same') return { file, resume: true };
          prompt = 'The saved file for "' + title + '" changed on disk. Locate it again to continue.';
        } else if (handle) {
          prompt = 'Read access to "' + title + '" was not granted. Locate the file to continue.';
        }
      } catch (_error) {
        // A missing or revoked device handle is recoverable through Locate file.
      }
    } else if (!locate && !store?.getHandle) {
      prompt = 'This browser cannot reopen saved files automatically. Locate "' + title + '" to continue.';
    }
    if (!current()) return null;
    showPickerMessage(prompt);
    const selected = await pickFile(current);
    if (!current() || !selected?.file) return null;
    const identity = compareBookIdentity(item, selected.file);
    if (identity === 'mismatch') {
      setFeedback('The selected file does not match "' + title + '". Its saved position was kept.', true);
      return null;
    }
    if (identity === 'same' && selected.handle && store?.saveHandle) {
      try {
        await store.saveHandle(key, selected.handle);
      } catch (_error) {
        // This file remains readable when handle persistence is unavailable.
      }
    }
    return { file: selected.file, resume: identity === 'same' };
  }

  async function openItem(id, { locate = false } = {}) {
    if (disposed || !isEnabled()) return null;
    const generation = ++openSequence;
    const current = () => !disposed && generation === openSequence;
    cancelPicker?.();
    const title = (item) => item.title || item.fileName || 'this History item';
    suppressDepth += 1;
    try {
      const item = await getItem(id);
      if (!current()) return null;
      if (!item) {
        setFeedback('This History item could not be found.', true);
        await renderLibrary();
        return null;
      }
      let opened;
      if (item.kind === 'paste') {
        if (typeof item.textContent !== 'string') throw new Error('The saved pasted text is missing.');
        if (actions.openPastedText) {
          opened = await actions.openPastedText(item.textContent, item.title || 'Pasted Text', { libraryItem: item });
        } else {
          emit('readrot:resume-paste', { item });
        }
      } else {
        const resolved = await fileForItem(item, locate, current);
        if (!current() || !resolved) return null;
        const options = resolved.resume ? { libraryItem: item } : { resume: false };
        if (actions.openFile) {
          opened = await actions.openFile(resolved.file, options);
        } else {
          emit('readrot:resume-file', { file: resolved.file, item: options.libraryItem });
        }
      }
      if (!current()) return null;
      if (opened === false) {
        setFeedback('Could not open "' + title(item) + '". The saved position was kept.', true);
        return null;
      }
      setFeedback('');
      hideOverlay(overlay);
      return item;
    } catch (_error) {
      if (current()) setFeedback('Could not open this History item.', true);
      return null;
    } finally {
      // Clear only our own loading message. An error can remain in History.
      if (current() && loadIndicator?.textContent === pickerMessage) {
        loadIndicator.textContent = '';
        loadIndicator.classList.add('hidden');
      }
      suppressDepth -= 1;
      if (current()) scheduleProgressUpdate(0);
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
    relocate: (id) => openItem(id, { locate: true }),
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
      cancelPicker?.();
      feedback?.remove();
      clearTimeout(progressTimer);
      progressTimer = null;
      cancelPendingConfirm();
      disposers.splice(0).forEach((dispose) => dispose());
    },
  };
}
