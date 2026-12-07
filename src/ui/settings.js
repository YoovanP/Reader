import {
  AppState,
  DEFAULT_SETTINGS,
  applySettingsToDOM,
  saveSettings,
} from '../utils/storage.js';

let settingsDirty = false;

const identity = (value) => value;
const asNumber = (value) => Number(value);
const asBoolean = (value) => Boolean(value);

const SETTING_CONTROLS = Object.freeze([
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

function isCompactLayout() {
  return window.matchMedia('(max-width: 900px), (orientation: portrait)').matches;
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

export function initSettings(options = {}) {
  const {
    onVisualChange,
    onTraversalChange,
    onFullscreen,
  } = options;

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

  document.getElementById('fullscreen-btn-setting')?.addEventListener('click', () => onFullscreen?.());

}
