import { $, uiText, icon, esc, toast, brandImage } from '../components/ui.js';
import { closeDialog, lastDialogFocus } from '../components/dialog.js';
import { connected, request } from '../bridge.js';
import { state } from '../store.js';
import { savePreferences } from './preferences.js';
import { renderProviderEditor } from './providers.js';

let onboardingStep = null;
let providerEpoch = 0;
export function updateOnboarding() {
  const p = KaipiLocale.current();
  if (p.android_onboarding_complete && p.android_language_confirmed && p.language) {
    if (onboardingStep) {
      onboardingStep = null;
      $('overlay').classList.remove('onboarding-overlay');
      closeDialog();
    }
    return;
  }
  if (!p.android_language_confirmed || !p.language) {
    if (onboardingStep !== 'language') showLanguageWelcome();
  } else if (onboardingStep !== 'provider') showProviderWelcome();
  else if (connected && !$('provider-editor')?.querySelector('#provider-form')) loadWelcomeProviders();
}

function welcomeShell(step) {
  if (!onboardingStep) lastDialogFocus();
  onboardingStep = step;
  $('overlay').hidden = false;
  $('overlay').classList.add('onboarding-overlay');
  $('dialog').className = 'dialog onboarding-dialog';
  $('dialog').dataset.step = step;
  $('app').inert = true;
  $('dialog').scrollTop = 0;
}

function showLanguageWelcome() {
  welcomeShell('language');
  let chosenLanguage = null;
  $('dialog').innerHTML =
    `<div class="welcome-brand">${brandImage()}<span>kaipi<span class="brand-dot">.</span></span></div>
    <div class="onboarding-progress" aria-label="Step 1 of 2"><span class="active"></span><span></span></div>
    <div class="onboarding-eyebrow">01 &nbsp; LANGUAGE · 语言</div>
    <h1 id="dialog-title" class="onboarding-title">选择你的语言<span>Choose your language</span></h1>
    <p class="onboarding-copy bilingual-copy">用你习惯的语言，让思路自由生长。<span>A little room for your ideas, in your own language.</span></p>
    <div id="welcome-languages" class="language-choices" role="radiogroup" aria-label="界面语言 / Interface language">
    <button type="button" class="language-choice" role="radio" aria-checked="false" data-language="zh">
        <span class="language-glyph">中</span><strong>简体中文</strong><small>Chinese, Simplified</small><span class="language-check">${icon('check')}</span></button>
      <button type="button" class="language-choice" role="radio" aria-checked="false" data-language="en">
        <span class="language-glyph latin">Aa</span><strong>English</strong><small>英文</small><span class="language-check">${icon('check')}</span></button></div>
    <button id="language-continue" class="button primary onboarding-primary" disabled>继续 <span class="bilingual-separator">/</span> Continue ${icon('right')}</button>
    <p class="onboarding-footnote">稍后可在设置中切换语言。<span>You can change this later in settings.</span></p>`;
  $('welcome-languages')
    .querySelectorAll('button')
    .forEach(
      (button) =>
        (button.onclick = () => {
          chosenLanguage = button.dataset.language;
          $('welcome-languages')
            .querySelectorAll('button')
            .forEach((item) => item.setAttribute('aria-checked', String(item === button)));
          $('language-continue').disabled = false;
        })
    );
  $('welcome-languages').onkeydown = (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const options = [...$('welcome-languages').querySelectorAll('button')];
    const current = options.indexOf(document.activeElement);
    const next = options[(current + 1) % options.length];
    next.focus();
    next.click();
  };
  $('language-continue').onclick = () => {
    if (!chosenLanguage) return;
    savePreferences({
      language: chosenLanguage,
      android_language_confirmed: true,
      android_onboarding_complete: false,
    });
    showProviderWelcome();
  };
  $('dialog').focus({ preventScroll: true });
}

function showProviderWelcome() {
  welcomeShell('provider');
  $('dialog').innerHTML =
    `<div class="welcome-brand compact">${brandImage()}<span>kaipi<span class="brand-dot">.</span></span>
    <button type="button" id="welcome-back" class="text-button">${uiText('返回')}</button></div>
    <div class="onboarding-progress" aria-label="Step 2 of 2"><span class="complete"></span><span class="active"></span></div>
    <div class="onboarding-eyebrow">02 &nbsp; ${uiText('连接你的模型')}</div>
    <h1 id="dialog-title" class="onboarding-title single">${uiText('连接你的模型')}</h1>
    <p class="onboarding-copy">${uiText('使用你自己的 API key，连接你信任的服务商。')}</p>
    <div id="provider-editor">
    <div class="provider-wait"><span class="engine-sprout" aria-hidden="true"><i></i><i></i><i></i></span><span>${uiText('正在读取服务商配置…')}</span></div></div>
    <div class="welcome-provider-footer">
    <p>${uiText('也可以稍后设置，但首次对话前仍需配置供应商。')}</p>
    <button id="provider-skip" class="text-button" type="button">${uiText('稍后配置')}${icon('right')}</button></div>`;
  $('welcome-back').onclick = () => {
    providerEpoch++;
    showLanguageWelcome();
  };
  $('provider-skip').onclick = () => finishOnboarding(true);
  if (connected) loadWelcomeProviders();
  $('dialog').focus({ preventScroll: true });
}

async function loadWelcomeProviders() {
  if (!connected || onboardingStep !== 'provider' || $('provider-editor')?.dataset.loading === 'true') return;
  const epoch = ++providerEpoch;
  $('provider-editor').dataset.loading = 'true';
  try {
    const config = await request('configuration');
    if (onboardingStep !== 'provider' || epoch !== providerEpoch) return;
    renderProviderEditor(config, () => finishOnboarding(false));
    $('provider-skip').textContent = uiText(config.models.length ? '继续使用当前连接' : '稍后配置');
  } catch (error) {
    if (onboardingStep === 'provider' && epoch === providerEpoch) {
      $('provider-editor').dataset.loading = 'false';
      $('provider-editor').innerHTML =
        `<p class="error-message">${esc(uiText(error.message))}</p><button id="retry-providers" class="button">${uiText('重新连接')}</button>`;
      $('retry-providers').onclick = loadWelcomeProviders;
    }
  }
}

function finishOnboarding(skipped) {
  savePreferences({ ...KaipiLocale.current(), android_onboarding_complete: true });
  providerEpoch++;
  onboardingStep = null;
  $('overlay').classList.remove('onboarding-overlay');
  closeDialog();
  if (skipped && !state?.configured) toast(uiText('已跳过。首次对话前仍需配置供应商。'));
}
