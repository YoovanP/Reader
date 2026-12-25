import { createNode } from './dom.js';

/**
 * Replaces `window.confirm` with an inline, accessible confirmation row.
 *
 * The row is inserted after `focusTarget` (or appended to `<body>`), focus
 * moves to the confirm button, and Escape cancels. A newer confirmation
 * replaces an older one. The row is removed from the DOM once answered.
 *
 * `onConfirm` is invoked after the row is removed, so callers can re-render
 * the surrounding list safely.
 */
export function confirmInline(options = {}) {
  const {
    doc = typeof document === 'undefined' ? null : document,
    focusTarget = null,
    message = '',
    confirmLabel = 'Confirm',
    cancelLabel = 'Cancel',
    onConfirm,
    onCancel,
    onResolve,
  } = options;

  if (!doc?.body) {
    return { cancel() {}, resolve() {} };
  }

  doc.getElementById('inline-confirm')?.remove();

  const row = createNode(doc, 'div', { className: 'inline-confirm' });
  row.id = 'inline-confirm';
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', 'Confirm action');

  const text = createNode(doc, 'span', { className: 'inline-confirm-text', text: message });
  text.setAttribute('aria-live', 'polite');
  text.dataset.role = 'message';

  const confirmButton = createNode(doc, 'button', { type: 'button', text: confirmLabel });
  confirmButton.className = 'inline-confirm-yes';
  confirmButton.dataset.role = 'confirm';

  const cancelButton = createNode(doc, 'button', { type: 'button', text: cancelLabel });
  cancelButton.className = 'inline-confirm-no';
  cancelButton.dataset.role = 'cancel';

  row.append(text, confirmButton, cancelButton);

  if (focusTarget?.isConnected && focusTarget.parentNode) {
    focusTarget.parentNode.insertBefore(row, focusTarget.nextSibling);
  } else {
    doc.body.appendChild(row);
  }

  let settled = false;
  const restoreFocusTo = focusTarget?.isConnected ? focusTarget : null;

  function onKeyDown(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      settle(false);
    }
  }

  row.addEventListener('keydown', onKeyDown);

  /**
   * Ends the confirmation. The row is removed first so handlers can safely
   * re-render the host; focus returns to the original target afterwards.
   */
  function settle(confirmed) {
    if (settled) {
      return;
    }
    settled = true;
    row.removeEventListener('keydown', onKeyDown);
    row.remove();
    try {
      if (confirmed) {
        onConfirm?.();
      } else {
        onCancel?.();
      }
    } finally {
      onResolve?.(confirmed);
      restoreFocusTo?.focus?.();
    }
  }

  confirmButton.addEventListener('click', () => settle(true));
  cancelButton.addEventListener('click', () => settle(false));

  confirmButton.focus?.();

  return {
    cancel() {
      settle(false);
    },
    resolve() {
      settle(true);
    },
  };
}
