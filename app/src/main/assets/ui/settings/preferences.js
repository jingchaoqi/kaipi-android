import { $, uiText, uiHtml, icon, toast, fail } from '../components/ui.js';
import { showDialog, closeDialog } from '../components/dialog.js';
import { connected, request } from '../bridge.js';

let pendingAppearance = null;
let pendingPreferences = null;
let preferenceWrite = null;
let refreshLanguage;

export function applyPreferences(next) {
  reconcilePreferences(next.preferences);
  if (pendingAppearance && connected) {
    const value = pendingAppearance;
    pendingAppearance = null;
    request('appearance', value).catch((error) => {
      pendingAppearance = value;
      fail(error);
    });
    KaipiTheme.apply(value);
  } else if (next.appearance) KaipiTheme.apply(next.appearance);
}

export function savePreferences(value) {
  const preferences = KaipiLocale.apply(value);
  pendingPreferences = preferences;
  refreshLanguage();
  flushPreferences();
  return preferences;
}

function flushPreferences() {
  if (!connected || !pendingPreferences || preferenceWrite) return;
  preferenceWrite = (async () => {
    while (pendingPreferences && connected) {
      const value = pendingPreferences;
      pendingPreferences = null;
      try {
        await request('preferences', value);
      } catch (error) {
        if (!pendingPreferences) pendingPreferences = value;
        throw error;
      }
    }
  })()
    .catch(fail)
    .finally(() => {
      preferenceWrite = null;
    });
}

function reconcilePreferences(remote) {
  if (
    !pendingPreferences &&
    !preferenceWrite &&
    remote?.android_language_confirmed &&
    ['zh', 'en'].includes(remote.language)
  )
    KaipiLocale.apply(remote);
  else if (
    !remote?.android_language_confirmed &&
    KaipiLocale.current().android_language_confirmed &&
    !preferenceWrite
  )
    pendingPreferences = KaipiLocale.current();
  flushPreferences();
}

function openLanguageSettings() {
  const current = KaipiLocale.current().language;
  showDialog(
    uiText('界面语言'),
    `<p class="dialog-description">${uiText('选择你习惯的语言，内容和代码保持原样。')}</p><div class="language-settings">${[
      ['zh', '简体中文', 'Chinese, Simplified'],
      ['en', 'English', '英文'],
    ]
      .map(
        ([id, name, detail]) =>
          `<button type="button" class="model-option ${current === id ? 'selected' : ''}" data-language-setting="${id}"><span>${name}<small>${detail}</small></span>${current === id ? icon('check') : ''}</button>`
      )
      .join('')}</div>`
  );
  $('dialog')
    .querySelectorAll('[data-language-setting]')
    .forEach(
      (button) =>
        (button.onclick = () => {
          savePreferences({ ...KaipiLocale.current(), language: button.dataset.languageSetting });
          closeDialog();
          toast(uiText('语言已保存。'));
        })
    );
}

function openAppearance() {
  showDialog(
    uiText('外观与色彩'),
    uiHtml`<p class="dialog-description">选择一种舒服的阅读氛围。更改即时生效，也会保存下来。</p>
    <div class="appearance-label">明暗模式</div>
    <div class="appearance-modes" id="appearance-modes"></div>
    <div class="appearance-label">强调色</div>
    <div class="appearance-colors" id="appearance-colors"></div>
    <div class="appearance-preview"><span class="preview-tag">${icon('branch')} 为思路留出空间</span><h3>让一个想法，自由生长。</h3>
    <p>在分支中探索，在主干上创造。<br>让界面退后，让内容走到前面。</p></div>
    <p class="theme-note" id="theme-note"></p>`
  );
  renderAppearance();
}

function renderAppearance() {
  const preference = KaipiTheme.current();
  $('appearance-modes').innerHTML = [
    ['system', 'system', uiText('跟随系统')],
    ['light', 'sun', uiText('浅色')],
    ['dark', 'moon', uiText('深色')],
  ]
    .map(
      ([mode, symbol, label]) =>
        `<button class="appearance-mode ${preference.mode === mode ? 'selected' : ''}" data-mode="${mode}" aria-pressed="${preference.mode === mode}">${icon(symbol)}${label}</button>`
    )
    .join('');
  $('appearance-colors').innerHTML = [
    ['forest', uiText('松绿'), '#547849'],
    ['indigo', uiText('靛蓝'), '#53648e'],
    ['clay', uiText('陶土'), '#91634b'],
  ]
    .map(
      ([color, label, swatch]) =>
        `<button class="color-option ${preference.color === color ? 'selected' : ''}" data-color="${color}" aria-pressed="${preference.color === color}"><span class="color-swatch" style="--swatch:${swatch}">${preference.color === color ? icon('check') : ''}</span>${label}</button>`
    )
    .join('');
  $('theme-note').textContent =
    preference.mode === 'system'
      ? uiText('将随系统自动切换浅色与深色。')
      : uiText('主题已应用，关闭后仍会保留。');
  $('appearance-modes')
    .querySelectorAll('button')
    .forEach(
      (button) =>
        (button.onclick = () => changeAppearance({ ...KaipiTheme.current(), mode: button.dataset.mode }))
    );
  $('appearance-colors')
    .querySelectorAll('button')
    .forEach(
      (button) =>
        (button.onclick = () => changeAppearance({ ...KaipiTheme.current(), color: button.dataset.color }))
    );
}

async function changeAppearance(value) {
  KaipiTheme.apply(value);
  renderAppearance();

  if (!connected) pendingAppearance = value;
  else
    try {
      await request('appearance', value);
    } catch (error) {
      pendingAppearance = value;
      fail(error);
    }
}

export function bindPreferences(render) {
  refreshLanguage = render;
  $('language-settings').onclick = openLanguageSettings;
  $('appearance-button').onclick = openAppearance;
}
