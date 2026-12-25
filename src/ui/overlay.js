let activeOverlay = null;
let returnFocusTo = null;
let initialized = false;

function resolveElement(target) {
  return typeof target === 'string' ? document.getElementById(target) : target;
}

function getFocusableElements(overlay) {
  return [...overlay.querySelectorAll(
    'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
  )].filter((element) => !element.hidden && element.getClientRects().length > 0);
}

export function initOverlayAccessibility() {
  if (initialized) {
    return;
  }

  document.querySelectorAll('[role="dialog"]').forEach((overlay) => {
    overlay.setAttribute('aria-hidden', String(!overlay.classList.contains('visible')));
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab' || !activeOverlay?.classList.contains('visible')) {
      return;
    }

    const focusable = getFocusableElements(activeOverlay);
    if (!focusable.length) {
      event.preventDefault();
      return;
    }

    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });

  initialized = true;
}

export function showOverlay(target, focusTarget) {
  const overlay = resolveElement(target);
  if (!overlay) {
    return;
  }

  if (activeOverlay && activeOverlay !== overlay) {
    hideOverlay(activeOverlay, { restoreFocus: false });
  }

  returnFocusTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  activeOverlay = overlay;
  overlay.classList.add('visible');
  overlay.setAttribute('aria-hidden', 'false');

  requestAnimationFrame(() => {
    const requested = resolveElement(focusTarget);
    const fallback = getFocusableElements(overlay)[0];
    (requested || fallback)?.focus();
  });
}

export function hideOverlay(target, options = {}) {
  const overlay = resolveElement(target);
  if (!overlay) {
    return;
  }

  overlay.classList.remove('visible');
  overlay.setAttribute('aria-hidden', 'true');
  if (activeOverlay === overlay) {
    activeOverlay = null;
    if (options.restoreFocus !== false && returnFocusTo?.isConnected) {
      returnFocusTo.focus();
    }
    returnFocusTo = null;
  }

  // Controllers listen for this to cancel transient state (e.g. an inline
  // confirmation) when their overlay closes.
  overlay.dispatchEvent?.(new CustomEvent('readrot:overlay-hidden', { detail: { overlay } }));
}

export function hideAllOverlays() {
  document.querySelectorAll('[role="dialog"].visible').forEach((overlay) => hideOverlay(overlay));
}
