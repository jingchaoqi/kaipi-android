import { $, uiText, uiHtml, icon, esc, toast, fail } from '../components/ui.js';
import {
  showDialog,
  closeDialog,
  confirmDialog,
  onboardingOpen,
  runDialogAction,
} from '../components/dialog.js';
import { connected, request } from '../bridge.js';
import { mutate } from '../store.js';
import { busy } from '../conversation/turn.js';

let providerSelection;

async function configuration() {
  const owner = $('dialog').firstElementChild;
  const config = await request('configuration');
  if ($('dialog').firstElementChild === owner && !onboardingOpen()) return config;
}

export async function openModelPicker() {
  try {
    const config = await configuration();
    if (!config) return;
    if (!config.models.length) return openSettings(config);
    const rows = config.models.map(({ provider, id }, i) => {
      const active = config.active === provider + '/' + id;
      return `<button class="model-option ${active ? 'selected' : ''}" data-model="${i}">
        <span>${esc(id)}<small>${esc(provider)}</small></span>${active ? icon('check') : ''}
      </button>`;
    });
    showDialog(
      uiText('选择模型'),
      uiHtml`
      <p class="dialog-description">为下一回合选择模型，历史记录保持原样。</p>
      ${rows.join('')}
      <div class="dialog-footer">
        <button id="manage-models" class="button">${icon('settings')}管理模型与服务商</button>
      </div>`
    );
    $('manage-models').onclick = () => openSettings(config);
    $('dialog')
      .querySelectorAll('[data-model]')
      .forEach(
        (button) =>
          (button.onclick = () => {
            const m = config.models[button.dataset.model];
            runDialogAction(button, () => mutate('model', { provider: m.provider, model: m.id }));
          })
      );
  } catch (error) {
    fail(error);
  }
}
const providerName = (id) => {
  const names = {
    anthropic: 'Anthropic',
    openai: 'OpenAI',
    gemini: 'Google Gemini',
    deepseek: 'DeepSeek',
    kimi: 'Kimi',
    ollama: 'Ollama',
    glm: 'GLM',
    qwen: 'Qwen',
    openrouter: 'OpenRouter',
    groq: 'Groq',
    opencode: 'OpenCode Zen',
  };
  const base = id.split('-')[0];
  return (
    (id === 'opencode-go' || id.startsWith('opencode-go-') ? 'OpenCode Go' : names[base] || base) +
    (id.includes('-anthropic') ? ' · Anthropic' : '') +
    (id.endsWith('-cn') ? ' · CN' : '')
  );
};
export async function openSettings(config) {
  if (onboardingOpen()) return;
  if (busy()) return toast(uiText('先停止或等待当前回合结束，再修改模型设置。'));
  try {
    if (!config) config = await configuration();
    if (!config || busy()) return;
    showDialog(
      uiText('模型与设置'),
      uiHtml`<p class="dialog-description">连接你选择的模型。配置保存在本机，只有模型请求会发送到你配置的服务商。</p><div id="provider-editor"></div>`
    );
    renderProviderEditor(config);
  } catch (error) {
    fail(error);
  }
}

function providerMark(p) {
  const id = p.id.split('-')[0];
  const marks = {
    anthropic: 'A',
    openai: 'O',
    gemini: 'G',
    deepseek: 'D',
    kimi: 'K',
    glm: 'Z',
    ollama: 'O',
    qwen: 'Q',
    openrouter: 'R',
    groq: 'G',
    opencode: 'C',
  };
  return `<span class="provider-mark" data-vendor="${esc(id)}" aria-hidden="true">${marks[id] || p.id[0].toUpperCase()}</span>`;
}

export function renderProviderEditor(config, onSaved) {
  // Draft keys belong only to this editor, including when switching providers.
  const editor = { providers: config.providers, drafts: new Map(), onSaved };
  const active = config.active.split('/')[0];
  if (!editor.providers.some((p) => p.id === providerSelection))
    providerSelection = editor.providers.some((p) => p.id === active) ? active : 'anthropic';
  $('provider-editor').innerHTML = `
    <div class="provider-picker">
      <span class="field-caption">${uiText('服务商')}</span>
      <button type="button" id="provider-select" class="provider-trigger" aria-haspopup="listbox"
        aria-controls="provider-options" aria-expanded="false"></button>
      <section id="provider-browser" class="provider-browser" hidden>
        <div class="provider-search-row">
          ${icon('search')}
          <input id="provider-search" placeholder="${uiText('搜索服务商')}" autocomplete="off" aria-label="${uiText('搜索服务商')}">
          <button type="button" id="provider-browser-close" class="icon-button" aria-label="${uiText('返回')}">${icon('close')}</button>
        </div>
        <div id="provider-options" class="provider-options" role="listbox" aria-label="${uiText('选择你的服务商')}"></div>
      </section>
    </div>
    <div id="provider-fields"></div>`;
  $('provider-select').onclick = () =>
    $('provider-browser').hidden ? openProviderPicker(editor) : closeProviderPicker();
  $('provider-select').onkeydown = (event) => {
    if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
      event.preventDefault();
      openProviderPicker(editor);
      $('provider-options').querySelector('[aria-selected=true]')?.focus();
    }
  };
  $('provider-search').oninput = () => renderProviderOptions(editor);
  $('provider-browser-close').onclick = closeProviderPicker;
  $('provider-options').onkeydown = (event) => {
    const options = [...$('provider-options').querySelectorAll('button')];
    const index = options.indexOf(document.activeElement);
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const next =
        event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? options.length - 1
            : Math.max(0, Math.min(options.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)));
      options[next]?.focus();
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeProviderPicker();
    }
  };
  providerFields(editor);
}

function openProviderPicker(editor) {
  $('provider-browser').hidden = false;
  $('provider-select').setAttribute('aria-expanded', 'true');
  $('provider-fields').hidden = true;
  $('provider-search').value = '';
  renderProviderOptions(editor);
  $('provider-search').focus({ preventScroll: true });
}

export function closeProviderPicker() {
  if (!$('provider-browser')) return;
  $('provider-browser').hidden = true;
  $('provider-fields').hidden = false;
  $('provider-select').setAttribute('aria-expanded', 'false');
  $('provider-select').focus({ preventScroll: true });
}

function renderProviderOptions(editor) {
  const query = $('provider-search').value.trim().toLowerCase();
  const list = editor.providers.filter((p) =>
    (providerName(p.id) + ' ' + p.id + ' ' + p.protocol).toLowerCase().includes(query)
  );
  const rows = list.map((p) => {
    const selected = p.id === providerSelection;
    const indicator = p.available ? `<span class="provider-connected">${uiText('已连接')}</span>` : '';
    return `<button type="button" class="provider-option" role="option" aria-selected="${selected}" data-provider="${esc(p.id)}">
      ${providerMark(p)}
      <span class="provider-option-copy">
        <strong>${esc(providerName(p.id))}</strong><small>${esc(p.protocol || p.id)}</small>
      </span>
      ${indicator}
      <span class="provider-option-check">${selected ? icon('check') : ''}</span>
    </button>`;
  });
  $('provider-options').innerHTML =
    rows.join('') || `<p class="provider-empty">${uiText('没有找到服务商')}</p>`;
  $('provider-options')
    .querySelectorAll('button')
    .forEach(
      (button) =>
        (button.onclick = () => {
          if ($('provider-url'))
            editor.drafts.set(providerSelection, {
              url: $('provider-url').value,
              key: $('provider-key').value,
              models: $('provider-models').value,
            });
          providerSelection = button.dataset.provider;
          closeProviderPicker();
          providerFields(editor);
        })
    );
}

function providerFields(editor) {
  const onboarding = !!editor.onSaved;
  const p = editor.providers.find((item) => item.id === providerSelection);
  const draft = editor.drafts.get(p.id);
  $('provider-select').innerHTML =
    `${providerMark(p)}<span class="provider-trigger-copy"><strong>${esc(providerName(p.id))}</strong><small>${esc(p.protocol || p.id)}</small></span><span class="provider-trigger-chevron">${icon('down')}</span>`;
  const suggested = p.suggested.slice(0, 3).join(', ');
  const models = draft?.models ?? (p.models.length ? p.models.join(', ') : suggested);
  const keyHint = p.has_key
    ? '已保存 · 留空保留现有 key'
    : p.needs_key
      ? '填写服务商提供的 API key'
      : '此服务无需 key';
  const actions = onboarding
    ? ''
    : uiHtml`<div class="provider-actions">
    <button id="catalog-refresh">刷新模型与价格</button>
    ${p.configured ? uiHtml`<button id="provider-remove" class="remove-provider">移除连接</button>` : ''}
  </div>`;
  $('provider-fields').innerHTML = uiHtml`<form id="provider-form" class="provider-form" novalidate>
    <label class="field">服务地址<input id="provider-url" type="url" value="${esc(draft?.url ?? p.url)}" spellcheck="false" autocomplete="off"></label>
    <label class="field">API key<input id="provider-key" type="password" autocomplete="new-password" autocapitalize="none" spellcheck="false" aria-describedby="provider-error" placeholder="${uiText(keyHint)}">
      <small>保存在应用私有目录，不进入对话或工作区。</small>
    </label>
    <label class="field">模型 ID<textarea id="provider-models" rows="2" spellcheck="false"
      placeholder="${esc(suggested)}">${esc(models)}</textarea>
      <small>使用英文逗号分隔。可填写服务商支持的自定义模型 ID。</small>
    </label>
    <div id="provider-error" class="error-message" role="alert"></div>
    <button id="provider-save" class="button primary" type="submit" ${!connected ? 'disabled' : ''}>${icon('check')}${uiText(onboarding ? '保存并开始' : '保存连接')}</button>
  </form>${actions}`;
  const key = $('provider-key');
  key.value = draft?.key || '';
  const validateKey = (value) => {
    if (!value && (!p.needs_key || p.has_key)) return true;
    if (value && !/[^\x21-\x7e]|['"`\\]/.test(value)) return true;
    key.setAttribute('aria-invalid', 'true');
    $('provider-error').textContent = uiText(value
      ? 'API key 不能包含空白、引号、反斜杠或不可见字符，请使用半角字符。'
      : '请填写 API key');
    key.focus();
    return false;
  };
  // Password inputs silently remove line breaks. Check the original paste first.
  key.onpaste = (event) => {
    const text = event.clipboardData?.getData('text/plain');
    if (text && !validateKey(text)) event.preventDefault();
  };
  key.oninput = () => {
    if (key.hasAttribute('aria-invalid')) {
      key.removeAttribute('aria-invalid');
      $('provider-error').textContent = '';
    }
  };
  $('provider-form').onsubmit = async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    if (!connected || $('provider-save').disabled) return;
    // A rejected paste leaves the previous value in the input. Don't silently
    // submit that value (or reuse a saved key) until the user edits the field.
    if (key.hasAttribute('aria-invalid')) return key.focus();
    if (!validateKey(key.value)) return;
    const fields = {
      provider: p.id,
      url: $('provider-url').value.trim(),
      key: key.value,
      models: $('provider-models').value,
    };
    $('provider-save').disabled = true;
    try {
      const next = await mutate('provider.save', fields);
      if (!form.isConnected) return;
      editor.drafts.clear();
      if (onboarding) editor.onSaved();
      else {
        closeDialog();
        toast(uiText(next.configured ? '连接已保存。可以开始对话了。' : '请先选择可用的模型。'));
      }
    } catch (error) {
      if (!form.isConnected) return fail(error);
      $('provider-error').textContent = uiText(error.message);
      $('provider-save').disabled = false;
    }
  };
  $('provider-remove')?.addEventListener('click', () =>
    confirmDialog(
      uiText('移除服务商连接？'),
      uiText('删除本机保存的地址、key 和模型列表。历史对话仍然保留。'),
      uiText('移除连接'),
      () => mutate('provider.remove', { provider: p.id }),
      true
    )
  );
  if ($('catalog-refresh'))
    $('catalog-refresh').onclick = async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      button.textContent = uiText('正在获取模型目录…');
      try {
        const preview = await request('catalog.preview', { provider: p.id });
        if (!button.isConnected) return;
        confirmDialog(
          uiText('更新模型目录'),
          uiHtml`将保留现有与自定义模型，更新后的列表包含 ${preview.models.length} 个模型。确认后保存模型与价格。`,
          uiText('保存更新'),
          () => mutate('catalog.save', preview, uiText('模型与价格已更新。'))
        );
      } catch (error) {
        if (!button.isConnected) return;
        $('provider-error').textContent = uiText(error.message);
        button.disabled = false;
        button.textContent = uiText('刷新模型与价格');
      }
    };
}

export function bindProviders() {
  $('settings').onclick = () => openSettings();
  $('provider-reminder').onclick = openModelPicker;
  $('model-picker').onclick = openModelPicker;
}
