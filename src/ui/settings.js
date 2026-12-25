import { AppState, DEFAULT_SETTINGS, applySettingsToDOM, saveSettings } from '../utils/storage.js';
import { createNode, findElement, queryRoot, viewOf } from './dom.js';
import { confirmInline } from './inline-confirm.js';

let settingsDirty = false;

const identity = (value) => value;
const asNumber = (value) => Number(value);
const asBoolean = (value) => Boolean(value);

export const SETTING_CONTROLS = Object.freeze([
  { id: 'theme-select', field: 'theme', parse: identity, callback: 'visual' },
  { id: 'font-family', field: 'fontFamily', parse: identity, callback: 'visual' },
  { id: 'font-size', field: 'fontSize', parse: asNumber, callback: 'visual' },
  { id: 'line-height', field: 'lineHeight', parse: asNumber, callback: 'visual' },
  { id: 'reading-width', field: 'readingWidth', parse: asNumber, callback: 'visual' },
  { id: 'letter-spacing', field: 'letterSpacing', parse: asNumber, callback: 'visual' },
  { id: 'paragraph-spacing', field: 'paragraphSpacing', parse: asNumber, callback: 'visual' },
  { id: 'bold-weight', field: 'boldWeight', parse: asNumber, callback: 'visual' },
  { id: 'bionic-weight', field: 'bionicWeight', parse: asNumber, callback: 'visual' },
  { id: 'font-color', field: 'fontColor', parse: identity, callback: 'visual' },
  { id: 'bg-color', field: 'readerBg', parse: identity, callback: 'visual' },
  { id: 'accent-color', field: 'accentColor', parse: identity, callback: 'visual' },
  { id: 'hide-toolbar-setting', field: 'hideToolbar', parse: asBoolean, callback: 'visual' },
  { id: 'keep-awake-setting', field: 'keepAwake', parse: asBoolean, callback: 'keepAwake' },
  { id: 'history-enabled-setting', field: 'historyEnabled', parse: asBoolean, callback: 'history' },
  {
    id: 'traversal-mode',
    field: 'traversalMode',
    parse: identity,
    callback: 'traversal',
    reset: false,
  },
  {
    id: 'chapter-mode',
    field: 'chapterMode',
    parse: identity,
    callback: 'traversal',
    reset: false,
  },
]);

// Optional controls created by the controller when index.html does not ship
// them yet. They are appended to the settings panel between the delegated
// setting rows and the action buttons.
const BACKUP_CONTROLS = Object.freeze([
  { id: 'backup-export-btn', label: 'Export Backup', action: 'exportBackup' },
  { id: 'backup-import-btn', label: 'Restore Backup', action: 'importBackup' },
]);

const BYOK_CONTROLS = Object.freeze([
  {
    provider: 'gemini',
    label: 'Gemini API Key',
    inputId: 'byok-key-gemini',
    saveId: 'byok-save-gemini',
    clearId: 'byok-clear-gemini',
  },
  {
    provider: 'openai',
    label: 'OpenAI API Key',
    inputId: 'byok-key-openai',
    saveId: 'byok-save-openai',
    clearId: 'byok-clear-openai',
  },
  {
    provider: 'openrouter',
    label: 'OpenRouter API Key',
    inputId: 'byok-key-openrouter',
    saveId: 'byok-save-openrouter',
    clearId: 'byok-clear-openrouter',
  },
]);

function isCompactLayout(view = typeof window === 'undefined' ? null : window) {
  return !!view?.matchMedia?.('(max-width: 900px), (orientation: portrait)').matches;
}

function setApplyButtonState() {
  const applyBtn = document.getElementById('apply-settings-btn');
  if (!applyBtn) {
    return;
  }
  applyBtn.disabled = !settingsDirty;
  applyBtn.textContent = settingsDirty ? 'Apply Settings *' : 'Apply Settings';
}

function syncSettingControl(definition) {
  const control = document.getElementById(definition.id);
  if (!control) {
    return;
  }

  if (control.type === 'checkbox') {
    control.checked = !!AppState.settings[definition.field];
  } else {
    control.value = String(AppState.settings[definition.field]);
  }
}

function syncSettingControls() {
  SETTING_CONTROLS.forEach(syncSettingControl);
}

function bindSettingControl(definition, callbacks) {
  const control = document.getElementById(definition.id);
  if (!control) {
    return;
  }

  const eventName = ['range', 'color', 'number'].includes(control.type) ? 'input' : 'change';
  control.addEventListener(eventName, (event) => {
    const raw = control.type === 'checkbox' ? event.target.checked : event.target.value;
    AppState.settings[definition.field] = definition.parse(raw);
    applySettingsToDOM();
    settingsDirty = true;
    setApplyButtonState();
    callbacks[definition.callback]?.();
  });
}

/**
 * Entry point for the executable settings controller.
 *
 * `rootEl` is the settings drawer (or any ancestor). `actions` carries the
 * app-facing coordination hooks that later waves inject:
 *
 * - onSettingsChange({ field, value }) after a delegated control changes
 * - onTraversalChange() when traversal or chapter mode changes (or on reset)
 * - onFullscreen() for the fullscreen controls and the `f` shortcut
 * - onHistoryChange() when History is enabled/disabled
 * - onKeepAwakeChange() when keep-awake changes
 * - exportBackup() / importBackup(file) for the backup section
 *   (successful imports get `{ apply: true, replace: true }` to reload state)
 * - backupUpload(inputFile) optional `{ pick, choose }` collector; the
 *   controller calls `pick()`, which resolves to a File or null
 * - keyManager lookup (KeyManager-like object) and getProviderKey(provider)
 *   for BYOK; `persist` toggles session-only storage (default true)
 */
export function init(rootEl, context = {}) {
  const { state = AppState, actions = {} } = context || {};
  const root = queryRoot(rootEl);
  const win = viewOf(rootEl) || (typeof window === 'undefined' ? null : window);
  const doc = root?.ownerDocument || (typeof document === 'undefined' ? null : document);
  const disposers = [];
  const createdIds = new Set();
  let disposed = false;
  let backupConfirm = null;
  let finishBackupPick = null;

  const on = (target, type, handler, options) => {
    if (!target?.addEventListener) {
      return;
    }
    target.addEventListener(type, handler, options);
    disposers.push(() => target.removeEventListener(type, handler, options));
  };

  const byId = (id) => findElement(root, id);

  const settings = () => state?.settings || AppState.settings;
  const panel = byId('settings-panel') || byId('settings-drawer') || root;
  const drawer = byId('settings-drawer');

  // --- delegated data-setting controls -------------------------------------
  const readValue = (control) => {
    if (control.type === 'checkbox') {
      return control.checked;
    }
    return control.value;
  };

  const applyField = (field, rawValue) => {
    const definition = SETTING_CONTROLS.find((entry) => entry.field === field);
    const parse = definition?.parse || identity;
    const target = settings();
    const value = parse(rawValue);
    if (Object.is(target[field], value)) {
      return;
    }
    target[field] = value;
    applySettingsToDOM();
    settingsDirty = true;
    setApplyButtonState();
    actions.onSettingsChange?.({ field, value: target[field] });
    const callback = definition?.callback;
    if (callback === 'traversal') {
      actions.onTraversalChange?.();
    } else if (callback === 'keepAwake') {
      actions.onKeepAwakeChange?.();
    } else if (callback === 'history') {
      actions.onHistoryChange?.();
    }
  };

  const isSettingControl = (control) => {
    if (!control) {
      return false;
    }
    if (control.dataset?.setting) {
      return true;
    }
    return SETTING_CONTROLS.some((definition) => definition.id === control.id);
  };

  const resolveField = (control) =>
    control.dataset?.setting ||
    SETTING_CONTROLS.find((definition) => definition.id === control.id)?.field;

  const onDelegatedInput = (event) => {
    const control = event.target;
    if (!isSettingControl(control)) {
      return;
    }
    const field = resolveField(control);
    if (!field) {
      return;
    }
    applyField(field, readValue(control));
  };

  // One delegated listener covers both existing ids and future data-setting
  // markup, including rows the panel gains after init.
  if (root?.addEventListener) {
    ['input', 'change'].forEach((type) => {
      root.addEventListener(type, onDelegatedInput);
      disposers.push(() => root.removeEventListener(type, onDelegatedInput));
    });
  }

  const syncControls = () => {
    SETTING_CONTROLS.forEach((definition) => {
      const control = byId(definition.id);
      if (control) {
        if (control.type === 'checkbox') {
          control.checked = !!settings()[definition.field];
        } else {
          control.value = String(settings()[definition.field]);
        }
      }
    });
    // Delegated controls that exist outside the legacy table.
    root?.querySelectorAll?.('[data-setting]').forEach((control) => {
      const field = control.dataset.setting;
      if (field && field in settings()) {
        if (control.type === 'checkbox') {
          control.checked = !!settings()[field];
        } else if (control.tagName === 'SELECT') {
          control.value = String(settings()[field]);
        }
      }
    });
  };

  settingsDirty = false;
  setApplyButtonState();
  syncControls();

  // --- drawer open/close ----------------------------------------------------
  const closeDrawer = () => {
    backupConfirm?.cancel();
    drawer?.classList.remove('visible');
  };

  on(byId('settings-btn'), 'click', () => {
    drawer?.classList.toggle('visible');
    if (isCompactLayout(win)) {
      byId('toc-sidebar')?.classList.remove('visible');
    }
  });

  on(byId('close-settings-btn'), 'click', closeDrawer);

  const onOutsideClick = (event) => {
    if (!drawer?.classList.contains('visible')) {
      return;
    }
    const target = event.target;
    if (!drawer.contains(target) && !target.closest?.('#settings-btn')) {
      closeDrawer();
    }
  };
  const outsideTarget = doc || root;
  outsideTarget?.addEventListener?.('click', onOutsideClick);
  disposers.push(() => outsideTarget?.removeEventListener?.('click', onOutsideClick));

  // --- actions --------------------------------------------------------------
  on(byId('apply-settings-btn'), 'click', () => {
    saveSettings();
    syncControls();
    settingsDirty = false;
    setApplyButtonState();
    actions.onSettingsChange?.({ field: null, value: null, applied: true });
  });

  on(byId('reset-style-btn'), 'click', () => {
    const resetControls = SETTING_CONTROLS.filter((definition) => definition.reset !== false);
    resetControls.forEach(({ field }) => {
      settings()[field] = DEFAULT_SETTINGS[field];
    });
    syncControls();
    applySettingsToDOM();
    settingsDirty = true;
    setApplyButtonState();

    const callbacksToRun = new Set(resetControls.map(({ callback }) => callback));
    callbacksToRun.forEach((callback) => {
      if (callback === 'traversal') actions.onTraversalChange?.();
      if (callback === 'keepAwake') actions.onKeepAwakeChange?.();
      if (callback === 'history') actions.onHistoryChange?.();
    });
  });

  on(byId('fullscreen-btn-setting'), 'click', () => actions.onFullscreen?.());

  const PRESETS = {
    paper: { theme: 'light', readerBg: '#faf7f2', fontColor: '#1e1b18', accentColor: '#8b5e34' },
    sepia: { theme: 'light', readerBg: '#f4ecd8', fontColor: '#3b2f23', accentColor: '#8a5a2b' },
    'warm-dark': { theme: 'dark', readerBg: '#161411', fontColor: '#e8dfd1', accentColor: '#c8a96e' },
    oled: { theme: 'dark', readerBg: '#000000', fontColor: '#e5e5e5', accentColor: '#c8a96e' },
  };
  root?.querySelectorAll?.('[data-preset]').forEach((btn) => {
    on(btn, 'click', () => {
      const preset = PRESETS[btn.dataset.preset];
      if (!preset) return;
      Object.assign(settings(), preset);
      saveSettings();
      syncControls();
      applySettingsToDOM();
      settingsDirty = false;
      setApplyButtonState();
      actions.onSettingsChange?.({ field: 'preset', value: btn.dataset.preset, applied: true });
    });
  });

  // --- backup import/export (injected) -------------------------------------
  const backupHost = panel || root;
  const sectionFor = (id) => {
    let section = byId(id);
    if (section || !backupHost || !doc) {
      return section;
    }
    section = createNode(doc, 'div', { className: 'setting-row inline backup-row' });
    section.id = id;
    const buttons = byId('apply-settings-btn');
    if (buttons?.parentNode && panel?.contains(buttons)) {
      panel.insertBefore(section, buttons.parentNode);
    } else {
      backupHost.appendChild(section);
    }
    createdIds.add(id);
    return section;
  };

  const backupSection = sectionFor('backup-settings');
  let backupPicker = byId('backup-import-input');
  if (!backupPicker && backupSection && doc) {
    backupPicker = doc.createElement('input');
    backupPicker.id = 'backup-import-input';
    backupPicker.type = 'file';
    backupPicker.accept = 'application/json,.json';
    backupPicker.hidden = true;
    backupSection.appendChild(backupPicker);
    createdIds.add(backupPicker.id);
  }
  on(backupPicker, 'change', () => finishBackupPick?.(backupPicker.files[0] || null));
  on(backupPicker, 'cancel', () => finishBackupPick?.(null));
  const backupStatus = backupSection
    ? createNode(doc, 'span', { className: 'backup-status' })
    : null;
  if (backupStatus) {
    backupStatus.id = 'backup-status';
    backupStatus.setAttribute('role', 'status');
    backupStatus.setAttribute('aria-live', 'polite');
    backupSection.appendChild(backupStatus);
    createdIds.add('backup-status');
  }

  const setBackupStatus = (text) => {
    if (!backupStatus) {
      return;
    }
    backupStatus.textContent = text || '';
    backupStatus.classList.toggle('hidden', !text);
  };

  BACKUP_CONTROLS.forEach(({ id, label, action }) => {
    let button = byId(id);
    if (!button && backupSection && doc) {
      button = createNode(doc, 'button', { type: 'button', text: label });
      button.id = id;
      backupSection.insertBefore(button, backupStatus || null);
      createdIds.add(id);
    }
    on(button, 'click', async () => {
      if (action === 'exportBackup') {
        if (typeof actions.exportBackup !== 'function') {
          setBackupStatus('Backup export is unavailable.');
          return;
        }
        try {
          await actions.exportBackup();
          setBackupStatus('Backup exported.');
        } catch (error) {
          setBackupStatus(`Could not export backup: ${error?.message || 'unknown error'}`);
        }
        return;
      }

      if (typeof actions.importBackup !== 'function') {
        setBackupStatus('Backup import is unavailable.');
        return;
      }
      backupConfirm?.cancel();
      button.disabled = true;
      const file = await pickBackupFile();
      button.disabled = false;
      if (!file || disposed) {
        return;
      }
      backupConfirm = confirmInline({
        doc,
        focusTarget: button,
        message: 'Restore this backup and replace your current library, highlights, and settings?',
        confirmLabel: 'Restore Backup',
        onResolve: () => {
          backupConfirm = null;
        },
        async onConfirm() {
          button.disabled = true;
          try {
            await actions.importBackup(file, { apply: true, replace: true });
            setBackupStatus('Backup restored.');
          } catch (error) {
            setBackupStatus('Could not restore backup: ' + (error?.message || 'unknown error'));
          } finally {
            button.disabled = false;
          }
        },
      });
    });
  });

  const pickBackupFile = async () => {
    if (typeof actions.backupUpload === 'function') {
      try {
        return (await actions.backupUpload({ accept: 'application/json,.json' })) || null;
      } catch (_error) {
        return null;
      }
    }
    if (!backupPicker) return null;
    return new Promise((resolve) => {
      finishBackupPick = (file) => {
        finishBackupPick = null;
        backupPicker.value = '';
        resolve(file);
      };
      backupPicker.click();
    });
  };

  // --- BYOK keys (injected) -------------------------------------------------
  const keyManager = actions.keyManager || null;
  const byokSection = (() => {
    let section = byId('byok-settings');
    if (section || !panel || !doc) {
      return section;
    }
    section = createNode(doc, 'div', { className: 'settings-section byok-section' });
    section.id = 'byok-settings';
    const heading = createNode(doc, 'h4', { text: 'API Keys' });
    const note = createNode(doc, 'p', {
      className: 'byok-note',
      text: 'Keys are stored on this device only and are never included in backups.',
    });
    section.append(heading, note);
    const buttons = byId('apply-settings-btn');
    if (buttons?.parentNode && panel.contains(buttons)) {
      panel.insertBefore(section, buttons.parentNode);
    } else {
      panel.appendChild(section);
    }
    createdIds.add('byok-settings');
    return section;
  })();

  let byokStatus = byId('byok-status');
  if (!byokStatus && byokSection && doc) {
    byokStatus = createNode(doc, 'p', { className: 'byok-status' });
    byokStatus.id = 'byok-status';
    byokStatus.setAttribute('role', 'status');
    byokSection.appendChild(byokStatus);
    createdIds.add('byok-status');
  }
  const setKeyStatus = (message) => {
    if (byokStatus) byokStatus.textContent = message;
  };
  BYOK_CONTROLS.forEach(({ provider, label, inputId, saveId, clearId }) => {
    if (!byokSection && !byId(inputId)) {
      return;
    }
    let input = byId(inputId);
    let saveButton = byId(saveId);
    let clearButton = byId(clearId);
    if (byokSection && doc) {
      if (!input) {
        const row = createNode(doc, 'div', { className: 'setting-row byok-row' });
        row.dataset.provider = provider;
        const rowLabel = createNode(doc, 'label', { text: label });
        rowLabel.setAttribute('for', inputId);
        input = doc.createElement('input');
        input.type = 'password';
        input.id = inputId;
        input.autocomplete = 'off';
        input.spellcheck = false;
        saveButton = createNode(doc, 'button', { type: 'button', text: 'Save Key' });
        saveButton.id = saveId;
        clearButton = createNode(doc, 'button', { type: 'button', text: 'Clear' });
        clearButton.id = clearId;
        const persistLabel = createNode(doc, 'label');
        const persist = doc.createElement('input');
        persist.id = 'byok-persist-' + provider;
        persist.type = 'checkbox';
        persistLabel.append(persist, ' Remember on this device');
        row.append(rowLabel, input, persistLabel, saveButton, clearButton);
        byokSection.appendChild(row);
        [inputId, persist.id, saveId, clearId].forEach((id) => createdIds.add(id));
      }
    }
    if (!input) {
      return;
    }
    const persistToggle = byId(`byok-persist-${provider}`);
    const readPersist = () => (persistToggle ? persistToggle.checked : true);
    const current = () => {
      try {
        return keyManager?.get?.(provider) ?? actions.getProviderKey?.(provider) ?? null;
      } catch (_error) {
        return null;
      }
    };
    const updateKey = (method, args) => {
      if (typeof keyManager?.[method] !== 'function') {
        setKeyStatus('Key storage is unavailable.');
        return;
      }
      let completed = false;
      try {
        completed = keyManager[method](provider, ...args) === true;
      } catch (_error) {
        // Some browsers block access to Web Storage.
      }
      const active = Boolean(current());
      input.placeholder = active ? 'Key saved' : '';
      const operation = method === 'clear' || (method === 'save' && !args[0]) ? 'clear' : 'save';
      if (!completed) {
        setKeyStatus(
          'Could not ' +
            operation +
            ' the key. ' +
            (active ? 'A key is still available.' : 'No key is currently available.'),
        );
        return;
      }
      input.value = '';
      setKeyStatus(operation === 'clear' ? 'Key cleared.' : 'Key saved.');
    };
    const save = () => updateKey('save', [input.value.trim(), readPersist()]);
    const clear = () => updateKey('clear', []);

    on(saveButton, 'click', save);
    on(input, 'keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        save();
      }
    });
    on(clearButton, 'click', clear);
    if (current()) {
      input.placeholder = 'Key saved';
    }
  });

  // --- app-facing methods ---------------------------------------------------
  const controller = {
    root: rootEl || null,

    closeDrawer,

    /** Applies and persists the reader settings. */
    apply() {
      saveSettings();
      syncControls();
      settingsDirty = false;
      setApplyButtonState();
    },

    /** Re-reads AppState into every control (e.g. after a backup import). */
    sync() {
      syncControls();
    },

    /** Toggles the hide-toolbar setting from any app surface. */
    setHideToolbar(hidden, { save = true } = {}) {
      settings().hideToolbar = !!hidden;
      syncControls();
      applySettingsToDOM();
      if (save) {
        saveSettings();
      }
      actions.onSettingsChange?.({ field: 'hideToolbar', value: !!hidden });
      if (!save) {
        settingsDirty = true;
        setApplyButtonState();
      }
    },

    isDirty() {
      return settingsDirty;
    },

    /** Shows a status message next to the backup controls. */
    setBackupStatus,

    /** Entry point used by the bootstrap for Ctrl+Shift+S style exports. */
    async exportBackup() {
      if (typeof actions.exportBackup !== 'function') {
        return null;
      }
      const result = await actions.exportBackup();
      setBackupStatus('Backup exported.');
      return result;
    },

    destroy() {
      if (disposed) {
        return;
      }
      disposed = true;
      backupConfirm?.cancel();
      finishBackupPick?.(null);
      disposers.splice(0).forEach((dispose) => dispose());
      // Controller-created markup is removed so a re-init starts clean;
      // markup shipped by index.html is left untouched.
      createdIds.forEach((id) => byId(id)?.remove());
      createdIds.clear();
    },
  };

  return controller;
}

/**
 * Legacy entry point retained until the Wave 2 bootstrap consumes `init()`.
 * Kept at the bottom so the controller remains the first export.
 */
export function initSettings(options = {}) {
  const { onVisualChange, onTraversalChange, onFullscreen } = options;

  const settingCallbacks = {
    visual: onVisualChange,
    traversal: onTraversalChange,
    keepAwake: options.onKeepAwakeChange,
    history: options.onHistoryChange,
  };

  settingsDirty = false;
  setApplyButtonState();

  const settingsBtn = document.getElementById('settings-btn');
  const closeSettingsBtn = document.getElementById('close-settings-btn');
  const tocSidebar = document.getElementById('toc-sidebar');
  const settingsDrawer = document.getElementById('settings-drawer');

  settingsBtn?.addEventListener('click', () => {
    settingsDrawer?.classList.toggle('visible');
    if (isCompactLayout()) {
      tocSidebar?.classList.remove('visible');
    }
  });

  closeSettingsBtn?.addEventListener('click', () => {
    settingsDrawer?.classList.remove('visible');
  });

  document.addEventListener('click', (e) => {
    const target = e.target;
    const clickedSettingsButton = target.closest?.('#settings-btn');

    if (settingsDrawer?.classList.contains('visible')) {
      if (!settingsDrawer.contains(target) && !clickedSettingsButton) {
        settingsDrawer.classList.remove('visible');
      }
    }
  });

  syncSettingControls();
  SETTING_CONTROLS.forEach((definition) => bindSettingControl(definition, settingCallbacks));

  document.getElementById('apply-settings-btn')?.addEventListener('click', () => {
    saveSettings();
    syncSettingControls();
    settingsDirty = false;
    setApplyButtonState();
  });

  document.getElementById('reset-style-btn')?.addEventListener('click', () => {
    const resetControls = SETTING_CONTROLS.filter((definition) => definition.reset !== false);
    resetControls.forEach(({ field }) => {
      AppState.settings[field] = DEFAULT_SETTINGS[field];
    });
    syncSettingControls();
    applySettingsToDOM();
    settingsDirty = true;
    setApplyButtonState();

    const callbacksToRun = new Set(resetControls.map(({ callback }) => callback));
    callbacksToRun.forEach((callback) => settingCallbacks[callback]?.());
  });

  document
    .getElementById('fullscreen-btn-setting')
    ?.addEventListener('click', () => onFullscreen?.());
}
