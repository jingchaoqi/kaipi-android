import { confirmDialog } from '../components/dialog.js';
import { $, uiText, uiHtml, icon, esc, toast, fail } from '../components/ui.js';
import { connected, request } from '../bridge.js';
import { state, changing, mutate } from '../store.js';
import { openModelPicker } from '../settings/providers.js';
import { wireFiles } from './attachments.js';
import { busy, retryTurn, sendTurn, stopTurn } from './turn.js';

// Draft text survives restarts. Attachment bytes only live in this WebView.
let drafts = {};
let session = null;
let attachments = [];
let nextPickerId = 0;
let selection = null;
let editVersion = 0;
export let explore = false;
try {
  drafts = JSON.parse(localStorage.getItem('kaipi.drafts') || '{}');
} catch {}

export function saveDraft() {
  if (!session) return;
  drafts[session] = { text: $('draft').value, attachments, explore };
  try {
    localStorage.setItem(
      'kaipi.drafts',
      JSON.stringify(
        Object.fromEntries(
          Object.entries(drafts).map(([id, draft]) => [id, { text: draft.text, explore: draft.explore }])
        )
      )
    );
  } catch {}
}

export function activateDraft(id) {
  if (id === session) return;
  const editedDuringStartup = !session && editVersion > 0;
  saveDraft();
  selection = null;
  session = id;
  if (editedDuringStartup) {
    saveDraft();
  } else {
    const saved = drafts[id] || {};
    $('draft').value = saved.text || '';
    attachments = saved.attachments || [];
    explore = !!saved.explore && !!state.nodes.length;
  }
  resizeDraft();
  renderAttachments();
}

export function setExplore(value) {
  explore = value;
  updateComposer();
  saveDraft();
}

function edited() {
  editVersion++;
  resizeDraft();
  updateComposer();
  saveDraft();
}

function send(event) {
  event.preventDefault();
  if (!connected || !state) return;
  if (busy()) return stopTurn();
  if (selection || changing) return;
  const text = $('draft').value.trim();
  if (!text && !attachments.length) return;
  if (!state.configured) {
    return openModelPicker();
  }
  const submitted = { text, attachments: attachments.slice(), explore };
  const version = editVersion;
  const owner = session;
  return sendTurn(submitted, () => {
    if (session !== owner) return;
    // Edits can arrive before the ACK. Retire only the sent text and files.
    if (version === editVersion) $('draft').value = '';
    attachments = attachments.filter((file) => !submitted.attachments.includes(file));
    resizeDraft();
    renderAttachments();
    saveDraft();
  }).catch(fail);
}

export function renderPending() {
  $('pending').innerHTML = state.pending
    .map((e) => {
      const node = state.nodes.find((n) => n.id === e.src_id);
      return uiHtml`<span class="graft-chip">${icon('graft')}<span>嫁接 ${esc(node?.label || e.src_id)} · ${{ leaf: uiText('问答'), 'leaf+summary': uiText('问答与摘要'), branch: uiText('整条分支') }[e.depth]}</span><button data-unstage="${esc(e.src_id)}" aria-label="移除嫁接" ${busy() ? 'disabled' : ''}>${icon('close')}</button></span>`;
    })
    .join('');
}

function renderAttachments() {
  const container = $('attachments');
  const chips = attachments.map((file, index) => {
    const symbol = file.thumbnail ? '<img alt="">' : icon('paperclip');
    return uiHtml`<span class="attachment-chip">${symbol}<span>${esc(file.name)}</span><button data-remove-file="${index}" type="button" aria-label="移除 ${esc(file.name)}">${icon('close')}</button></span>`;
  });
  for (const name of selection?.names || []) {
    chips.push(`<span class="attachment-chip preparing"><i aria-hidden="true"></i><span>${esc(name)}</span></span>`);
  }
  container.innerHTML = chips.join('');
  container.setAttribute('aria-busy', String(!!selection));
  container.querySelectorAll('img').forEach((img) => {
    const index = img.parentElement.querySelector('button').dataset.removeFile;
    img.src = 'data:image/webp;base64,' + attachments[index].thumbnail;
  });
  if (selection) {
    container.scrollTop = container.scrollHeight;
    container.scrollLeft = container.scrollWidth;
  }
  updateComposer();
}

function resizeDraft() {
  $('draft').style.height = 'auto';
  $('draft').style.height = Math.min(180, $('draft').scrollHeight) + 'px';
}

export function updateComposer() {
  $('cursor-chip').hidden = !connected;
  $('context-size').hidden = !connected || !state?.configured;
  $('provider-reminder').hidden = !connected || !!state?.configured;
  const running = busy();
  $('send').disabled = !connected || (!running && (changing || !!selection || (!$('draft').value.trim() && !attachments.length)));
  $('send').classList.toggle('stopping', running);
  $('send').innerHTML = icon(running ? 'stop' : 'arrow');
  $('send').setAttribute('aria-label', running ? uiText('停止生成') : uiText('发送消息'));
  $('explore-toggle').setAttribute('aria-pressed', String(explore));
  $('explore-toggle').disabled = running || changing || !state?.nodes.length;
  $('attach').disabled = running || changing || !connected || !!selection;
  $('draft').placeholder = running ? uiText('正在生成，你也可以先写下一个想法…') : uiText('写下你的想法…');
}

export function renderEngineStatus() {
  $('cursor-chip').hidden = !connected;
  $('connection').hidden = connected;
  if (connected) return;
  $('connection').className = 'connection';
  $('connection').innerHTML =
    `<span class="engine-sprout" aria-hidden="true"><i></i><i></i><i></i></span><span>${uiText('正在加载kaipi引擎')}</span>`;
}

export function clearFileSelection() {
  selection = null;
  renderAttachments();
}

export function fileEvent(event, { id, value }) {
  // A draft switch invalidates the entire picker, including late errors and cancellation.
  if (!id || selection?.id !== id) return;
  if (event === 'filesLoading') {
    selection.names = Array(value).fill(uiText('正在读取附件…'));
    renderAttachments();
  } else if (event === 'fileError') {
    clearFileSelection();
    toast(value);
  } else {
    addAttachments(value);
  }
}

async function addAttachments(files, read = false) {
  if (!files.length) return clearFileSelection();
  if (attachments.length + files.length > 8) {
    clearFileSelection();
    return toast(uiText('每条消息最多添加 8 个附件。'));
  }
  const batch = { names: files.map((file) => file.name || uiText('附件')) };
  selection = batch;
  renderAttachments();
  try {
    const incoming = read ? await readFiles(files) : files;
    if (selection !== batch) return;
    const all = [...attachments, ...incoming];
    const descriptions = await request('attachments', { attachments: wireFiles(all) });
    if (selection !== batch) return;
    const added = descriptions.slice(-incoming.length);
    attachments.push(...incoming.map((file, i) => ({ ...file, ...added[i] })));
    saveDraft();
  } catch (error) {
    if (selection === batch) fail(error);
  } finally {
    if (selection === batch) clearFileSelection();
  }
}

async function readFiles(files) {
  let total = attachments.reduce((sum, a) => sum + a.data.length * 0.75, 0);
  const result = [];
  for (const file of files) {
    total += file.size;
    if (file.size > 20 * 1024 * 1024 || total > 40 * 1024 * 1024)
      throw new Error(uiText('附件过大：单个最多 20 MiB，合计最多 40 MiB。'));
    const data = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1]);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
    result.push({ name: file.name || uiText('附件'), data });
  }
  return result;
}

function addBrowserFiles(files) {
  if (selection) return toast(uiText('正在处理附件…'));
  if (files.length) addAttachments(files, true);
}

export function bindComposer() {
  $('composer').onsubmit = send;
  $('draft').oninput = edited;
  $('explore-toggle').onclick = () => setExplore(!explore);
  document.querySelectorAll('.starter').forEach(
    (button) =>
      (button.onclick = () => {
        $('draft').value = button.dataset.prompt;
        edited();
        $('draft').focus();
      })
  );
  $('draft').onkeydown = (event) => {
    if (
      event.key === 'Enter' &&
      !event.shiftKey &&
      !event.isComposing &&
      event.keyCode !== 229 &&
      !matchMedia('(pointer:coarse)').matches
    ) {
      event.preventDefault();
      if (busy()) toast(uiText('当前回合结束后可以发送，草稿会保留。'));
      else send(event);
    }
  };
  $('pending').onclick = (event) => {
    const button = event.target.closest('[data-unstage]');
    if (button) mutate('unstage', { id: button.dataset.unstage }).catch(fail);
  };
  $('attachments').onclick = (event) => {
    const button = event.target.closest('[data-remove-file]');
    if (button) {
      attachments.splice(Number(button.dataset.removeFile), 1);
      renderAttachments();
      saveDraft();
    }
  };
  $('attach').onclick = () => {
    if (window.Native?.pickFile) {
      selection = { id: String(++nextPickerId), names: [] };
      renderAttachments();
      Native.pickFile(selection.id);
    } else $('file-input').click();
  };
  $('file-input').onchange = () => {
    addBrowserFiles([...$('file-input').files]);
    $('file-input').value = '';
  };
  document.addEventListener('paste', (event) => {
    if (event.clipboardData?.files.length && $('overlay').hidden) {
      event.preventDefault();
      addBrowserFiles([...event.clipboardData.files]);
    }
  });
  document.addEventListener('dragover', (event) => {
    if (event.dataTransfer.types.includes('Files')) {
      event.preventDefault();
      document.body.classList.add('dragging');
    }
  });
  document.addEventListener('dragleave', (event) => {
    if (!event.relatedTarget) document.body.classList.remove('dragging');
  });
  document.addEventListener('drop', (event) => {
    event.preventDefault();
    document.body.classList.remove('dragging');
    if (event.dataTransfer.files.length) addBrowserFiles([...event.dataTransfer.files]);
  });
  window.addEventListener('beforeunload', saveDraft);
}

export async function retryLatest() {
  if (busy() || changing) return;
  if (!connected) return toast(uiText('本地引擎尚未连接，请稍候或重新连接。'));
  if (!state?.retryable || !state.latest_attempt) return;
  if (!state.configured) return openModelPicker();
  const attempt = state.latest_attempt;
  const retry = async () => {
    if (!connected || busy() || changing || !state.configured || !state.retryable || state.latest_attempt?.id !== attempt.id)
      throw new Error(uiText('会话状态已变化，请重新确认。'));
    await retryTurn(attempt);
  };
  if (attempt.command_started || attempt.has_tools || attempt.status === 'tombstone') {
    confirmDialog(
      uiText('重新运行上一轮？'),
      uiText('本轮可能已执行工具操作。重试会使用当前模型重新开始，已有文件改动不会自动撤销。'),
      uiText('重新运行'),
      retry
    );
  } else await retry().catch(fail);
}
