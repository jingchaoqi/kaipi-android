import { rail } from '../navigation.js';
import { $, uiText, uiHtml, icon, esc, toast, hideToast, copy } from '../components/ui.js';
import { showDialog, closeDialog } from '../components/dialog.js';
import { disconnect } from '../bridge.js';
import { busy } from '../conversation/turn.js';
import { saveDraft, renderEngineStatus, clearFileSelection } from '../conversation/composer.js';
import { changing } from '../store.js';

let workspaceBrowser = { request: 0, path: '' };
let fileDelete = null,
  fileDeleteRequest = 0;
export function workspaceDialog(items) {
  if (!items.length) return toast(uiText('当前只有一个本地工作区。'));
  showDialog(
    uiText('本地工作区'),
    uiHtml`${items.map((w) => `<button class="model-option" data-workspace="${esc(w.id)}">${icon('folder')}<span>${esc(w.is_default ? uiText('默认工作区') : w.name)}</span>${icon('right')}</button>`).join('')}<div class="dialog-footer"><button id="browse-workspace" class="button">${icon('folder')}${uiText('工作区文件')}</button></div>`
  );
  $('browse-workspace').onclick = () => browseWorkspace('');
  $('dialog')
    .querySelectorAll('[data-workspace]')
    .forEach(
      (button) =>
        (button.onclick = () => {
          if (busy()) return toast(uiText('请先结束当前回合再切换工作区。'));
          if (changing) return toast(uiText('正在切换，请稍候。'));
          saveDraft();
          disconnect(uiText('正在切换工作区'));
          clearFileSelection();
          closeDialog();
          renderEngineStatus();
          Native.workspace(button.dataset.workspace);
        })
    );
}

function previewAppearance() {
  const style = getComputedStyle(document.documentElement);
  return JSON.stringify({
    language: KaipiLocale.current().language,
    dark: document.documentElement.dataset.theme === 'dark',
    background: style.getPropertyValue('--bg').trim(),
    ink: style.getPropertyValue('--ink').trim(),
    surface: style.getPropertyValue('--light-green').trim(),
    accent: style.getPropertyValue('--accent-text').trim(),
  });
}

function openWorkspaceFile(path, link = false) {
  if (!window.Native?.openWorkspaceFile) return toast(uiText('请在 Android 应用中打开工作区文件。'));
  try {
    // Markdown URLs encode spaces and Unicode; native resolution enforces the workspace boundary.
    const value = !link || /^file:/i.test(path) ? path : decodeURIComponent(path.split(/[?#]/, 1)[0]);
    Native.openWorkspaceFile(value, previewAppearance());
  } catch {
    toast(uiText('无法识别这个文件路径。'));
  }
}

function browseWorkspace(path = '', scroll = 0) {
  if (!window.Native?.listWorkspaceFiles) return toast(uiText('请在 Android 应用中打开工作区文件。'));
  const refreshing =
    !$('overlay').hidden &&
    $('dialog').classList.contains('workspace-files-dialog') &&
    $('workspace-file-status') &&
    path === workspaceBrowser.path;
  workspaceBrowser = { request: workspaceBrowser.request + 1, path, scroll };
  if (refreshing) {
    $('dialog')
      .querySelectorAll('.workspace-file-list button, #refresh-workspace-files')
      .forEach((button) => (button.disabled = true));
    $('workspace-file-status').textContent = uiText('正在读取文件…');
  } else {
    showDialog(
      uiText('工作区文件'),
      `<div class="workspace-file-loading" role="status"><span class="engine-sprout" aria-hidden="true"><i></i><i></i><i></i></span>${uiText('正在读取文件…')}</div>`
    );
    $('dialog').classList.add('workspace-files-dialog');
  }
  Native.listWorkspaceFiles(String(workspaceBrowser.request), path);
}

function fileActions(file, i, workspace) {
  if (file.directory) return '';
  const save = uiText('保存到 Downloads');
  const share = uiText('分享文件');
  const remove = uiText('删除文件');
  const canDelete = file.revision && workspace && window.Native?.deleteWorkspaceFile;
  return `<button class="icon-button" data-save-file="${i}" aria-label="${save}" title="${save}">${icon('download')}</button>
    <button class="icon-button" data-share-file="${i}" aria-label="${share}" title="${share}">${icon('share')}</button>
    <button class="icon-button file-delete-button" data-delete-file="${i}" aria-label="${esc(remove + ' ' + file.name)}"
      title="${remove}" ${canDelete ? '' : 'disabled'}>${icon('trash')}</button>`;
}

function fileRows({ entries, workspace }, failed) {
  if (failed) return `<p class="file-empty" role="alert">${uiText('无法读取这个目录。')}</p>`;
  if (!entries.length)
    return `<div class="file-empty">${icon('folder')}
    <p>${uiText('这里还没有文件')}</p><small>${uiText('让 kaipi 创建的文件，会出现在这里。')}</small></div>`;
  return entries
    .map(
      (file, i) => `<div class="workspace-file-row">
    <button class="workspace-file-main" data-file-index="${i}">
      <span class="file-kind">${icon(file.directory ? 'folder' : 'file')}</span>
      <span><strong>${esc(file.name)}</strong><small>${file.directory ? uiText('文件夹') : fileSize(file.size)}</small></span>
      ${file.directory ? icon('right') : ''}
    </button>
    ${fileActions(file, i, workspace)}
  </div>`
    )
    .join('');
}

function directoryHTML(data, failed) {
  const parts = data.path.split('/').filter(Boolean);
  const crumbs = parts
    .map(
      (part, i) =>
        `<span>/</span><button data-directory="${esc(parts.slice(0, i + 1).join('/'))}">${esc(part)}</button>`
    )
    .join('');
  return `<p class="dialog-description">${uiText('这里保存着当前工作区的文件。打开预览，或保存一份到 Downloads。')}</p>
    <nav class="file-breadcrumbs" aria-label="${uiText('文件路径')}">
      <button data-directory="">${uiText('工作区')}</button>${crumbs}
      <button id="refresh-workspace-files" class="icon-button" aria-label="${uiText('刷新文件')}">${icon('refresh')}</button>
    </nav>
    <div class="workspace-file-list">${fileRows(data, failed)}</div>
    <div class="dialog-footer">
      <button id="save-workspace-directory" class="button">${icon('download')}${uiText('保存文件夹为 ZIP')}</button>
    </div>
    <p class="file-status" id="workspace-file-status" role="status">${uiText('文件保留在本机，保存与分享会创建副本。')}</p>`;
}

export function workspaceFilesReceived(value) {
  if (value.status === 'deleted' || value.status === 'delete_error') return fileDeleteReceived(value);
  if (value.status === 'directory') return browseWorkspace(value.data);
  if (value.status === 'listed' || value.status === 'list_error') {
    if (
      value.request !== String(workspaceBrowser.request) ||
      $('overlay').hidden ||
      !$('dialog').classList.contains('workspace-files-dialog')
    )
      return;
    const data = value.status === 'listed' ? value.data : { path: workspaceBrowser.path, entries: [] };
    workspaceBrowser.path = data.path;
    workspaceBrowser.workspace = data.workspace;
    showDialog(uiText('工作区文件'), directoryHTML(data, value.status === 'list_error'));
    $('dialog').classList.add('workspace-files-dialog');
    $('save-workspace-directory').onclick = () => Native.saveWorkspaceFile(data.path);
    $('refresh-workspace-files').onclick = () => browseWorkspace(data.path);
    $('dialog')
      .querySelectorAll('[data-directory]')
      .forEach((button) => {
        button.onclick = () => browseWorkspace(button.dataset.directory);
      });
    $('dialog').querySelector('.workspace-file-list').onclick = (event) => {
      const button = event.target.closest('button');
      if (!button || button.disabled) return;
      const { fileIndex, saveFile, shareFile, deleteFile } = button.dataset;
      const file = data.entries[fileIndex ?? saveFile ?? shareFile ?? deleteFile];
      if (!file) return;
      if (saveFile !== undefined) Native.saveWorkspaceFile(file.path);
      else if (shareFile !== undefined) Native.shareWorkspaceFile(file.path);
      else if (deleteFile !== undefined) confirmFileDelete(file, button);
      else if (file.directory) browseWorkspace(file.path);
      else openWorkspaceFile(file.path);
    };
    $('dialog').querySelector('.workspace-file-list').scrollTop = workspaceBrowser.scroll || 0;
    return;
  }
  const status = $('workspace-file-status');
  if (status && !$('overlay').hidden) status.textContent = uiText(value.data);
  else toast(value.data);
}

function confirmFileDelete(file, trigger) {
  if (file.directory || !file.revision || !workspaceBrowser.workspace || !window.Native?.deleteWorkspaceFile)
    return;
  hideToast();
  const ticket = {
    id: `file-delete:${++fileDeleteRequest}`,
    file,
    trigger,
    workspace: workspaceBrowser.workspace,
    directory: workspaceBrowser.path,
    scroll: $('dialog').querySelector('.workspace-file-list').scrollTop,
    phase: 'confirm',
    timer: null,
  };
  fileDelete = ticket;
  $('file-delete-dialog').innerHTML =
    `<div class="dialog-header"><h2 id="file-delete-title">${icon('warning')}${uiText('删除这个文件？')}</h2>
    <button id="file-delete-close" class="icon-button" aria-label="${uiText('关闭对话框')}">${icon('close')}</button></div>
    <div class="delete-file-target">${icon('file')}<span><strong>${esc(file.name)}</strong><small>${esc(file.path.includes('/') ? file.path : fileSize(file.size))}</small></span></div>
    <p class="delete-file-warning">${uiText('删除后无法恢复。')}</p>
    <p class="dialog-description">${uiText('文件将从当前工作区中永久删除。')}</p>
    <div id="file-delete-error" class="error-message" role="alert"></div>
    <div class="dialog-footer">
      <button id="file-delete-cancel" class="button">${uiText('取消')}</button>
      <button id="file-delete-confirm" class="button danger">${uiText('永久删除')}</button></div>`;
  $('dialog').inert = true;
  $('dialog').setAttribute('aria-hidden', 'true');
  $('file-delete-overlay').hidden = false;
  $('file-delete-close').onclick = $('file-delete-cancel').onclick = closeFileDelete;
  $('file-delete-confirm').onclick = () => {
    if (fileDelete !== ticket || ticket.phase !== 'confirm') return;
    ticket.phase = 'deleting';
    for (const id of ['file-delete-confirm', 'file-delete-cancel', 'file-delete-close'])
      $(id).disabled = true;
    $('file-delete-confirm').textContent = uiText('正在删除…');
    ticket.timer = setTimeout(() => {
      if (fileDelete === ticket && ticket.phase === 'deleting')
        fileDeleteFailed(ticket, uiText('删除结果尚未确认，请返回列表检查。'));
    }, 15000);
    try {
      Native.deleteWorkspaceFile(ticket.workspace, ticket.id, file.path, file.revision);
    } catch {
      fileDeleteFailed(ticket, uiText('无法删除文件，请刷新列表后重试。'));
    }
  };
  requestAnimationFrame(() => {
    if (fileDelete === ticket && !$('file-delete-dialog').contains(document.activeElement))
      $('file-delete-cancel').focus({ preventScroll: true });
  });
}

export function closeFileDelete() {
  const ticket = fileDelete;
  if (!ticket || ticket.phase === 'deleting') return;
  clearTimeout(ticket.timer);
  fileDelete = null;
  $('file-delete-overlay').hidden = true;
  $('file-delete-dialog').innerHTML = '';
  $('dialog').inert = false;
  $('dialog').removeAttribute('aria-hidden');
  if (ticket.trigger?.isConnected) ticket.trigger.focus({ preventScroll: true });
  else $('dialog').focus({ preventScroll: true });
  if (ticket.phase === 'failed' && workspaceBrowser.workspace === ticket.workspace)
    browseWorkspace(ticket.directory, ticket.scroll);
}

function fileDeleteFailed(ticket, message) {
  clearTimeout(ticket.timer);
  ticket.phase = 'failed';
  $('file-delete-error').textContent = uiText(message);
  $('file-delete-confirm').textContent = uiText('永久删除');
  $('file-delete-confirm').disabled = true;
  $('file-delete-cancel').disabled = $('file-delete-close').disabled = false;
  $('file-delete-cancel').textContent = uiText('返回列表');
}

function fileDeleteReceived(value) {
  const ticket = fileDelete;
  if (!ticket || value.request !== ticket.id) return;
  if (value.status === 'delete_error') {
    fileDeleteFailed(ticket, value.data);
    return;
  }
  clearTimeout(ticket.timer);
  ticket.phase = 'done';
  closeFileDelete();
  if (
    workspaceBrowser.workspace === ticket.workspace &&
    !$('overlay').hidden &&
    $('dialog').classList.contains('workspace-files-dialog')
  )
    browseWorkspace(ticket.directory, ticket.scroll);
  toast(uiText('已删除。'));
}

function fileSize(size) {
  if (size < 1024) return `${size} B`;
  return size < 1048576 ? `${(size / 1024).toFixed(1)} KB` : `${(size / 1048576).toFixed(1)} MB`;
}

export function bindFiles() {
  $('workspace').onclick = () => {
    if (window.Native?.workspaces) Native.workspaces();
    else toast(uiText('本地工作区'));
  };
  $('workspace-files').onclick = () => {
    rail(false);
    browseWorkspace('');
  };
  $('file-delete-overlay').onclick = (event) => {
    if (event.target === $('file-delete-overlay')) closeFileDelete();
  };
  document.addEventListener('click', (event) => {
    const anchor = event.target.closest('.markdown a');
    if (anchor) {
      event.preventDefault();
      if (anchor.hasAttribute('data-workspace-file')) openWorkspaceFile(anchor.dataset.workspaceFile, true);
      else copy(anchor.getAttribute('href'));
    }
  });
}
