// Android entry point. Views read the last snapshot and own their transient UI state.
import { bindBridge, connected, disconnect } from './bridge.js';
import { state, changing, bindStore, acceptSnapshot } from './store.js';
import { $, uiHtml, toast } from './components/ui.js';
import { bindDialog, closeDialog, onboardingOpen } from './components/dialog.js';
import { bindNavigation, rail } from './navigation.js';
import {
  bindTurns,
  live,
  syncTurn,
  interruptTurn,
  turnEvent,
  unfinishedAttempt,
} from './conversation/turn.js';
import {
  bindComposer,
  activateDraft,
  renderEngineStatus,
  renderPending,
  fileEvent,
  clearFileSelection,
  updateComposer,
} from './conversation/composer.js';
import {
  bindMessages,
  nearBottom,
  scrollBottom,
  renderHistory,
  renderLive,
} from './conversation/messages.js';
import { renderHeader } from './conversation/header.js';
import { bindSessions, renderSessions } from './conversation/sessions.js';
import { bindTree, refreshTree, closeTree, inspectNode, exploreFrom } from './context/tree.js';
import { bindPreferences, applyPreferences } from './settings/preferences.js';
import { updateOnboarding } from './settings/onboarding.js';
import { bindProviders, closeProviderPicker } from './settings/providers.js';
import { bindUpdates, updateReceived } from './settings/updates.js';
import { bindFiles, closeFileDelete, workspaceDialog, workspaceFilesReceived } from './workspace/files.js';

function render(changed = false) {
  if (state) {
    renderHeader();
    renderSessions();
    renderHistory();
    renderPending();
    refreshTree(changed);
  }
  updateComposer();
  if (!connected) renderEngineStatus();
}

function mutationChanged() {
  updateComposer();
  $('new-chat').disabled = $('rename').disabled = changing || !!live;
  document.querySelectorAll('[data-retry-turn], [data-node-action="retry"]').forEach((button) => {
    button.disabled = changing || !!live || !connected;
  });
}

function snapshotReceived(previous, source) {
  const changed = previous?.session !== state.session;
  const follow = changed || nearBottom();
  syncTurn(changed, source);
  applyPreferences(state);
  activateDraft(state.session);
  render(changed);
  if (follow) scrollBottom(false);
  updateOnboarding();
}

function turnStarted() {
  render();
  scrollBottom();
}

let frame = 0;
function progress(event) {
  const starting = !live;
  turnEvent(event);
  if (starting) render();
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    if (!live) return;
    renderLive();
  });
}

function disconnected(text) {
  disconnect(text);
  interruptTurn();
  clearFileSelection();
  updateComposer();
  if (state) renderHistory();
  $('connection').hidden = false;
  $('connection').className = 'connection error';
  toast(text);
  $('connection').innerHTML = uiHtml`<span>引擎连接中断</span><button id="retry-engine">重新连接</button>`;
  $('retry-engine').onclick = () => {
    renderEngineStatus();
    window.Native?.retry();
  };
}

function receive(event, data) {
  switch (event) {
    case 'initializing':
      if (!connected) renderEngineStatus();
      break;
    case 'ready':
      $('connection').hidden = true;
      acceptSnapshot(data, event);
      break;
    case 'settled': {
      const error = live?.error;
      acceptSnapshot(data, event);
      if (error && !unfinishedAttempt()) toast(error);
      break;
    }
    case 'turn':
      progress(data);
      break;
    case 'fatal':
    case 'disconnected':
      disconnected(data);
      break;
    case 'filesLoading':
    case 'files':
    case 'fileError':
      fileEvent(event, data);
      break;
    case 'workspaces':
      workspaceDialog(data);
      break;
    case 'update':
      updateReceived(data);
      break;
    case 'workspaceFiles':
      workspaceFilesReceived(data);
      break;
  }
}

function back() {
  if (!$('file-delete-overlay').hidden) closeFileDelete();
  else if ($('provider-browser') && !$('provider-browser').hidden) closeProviderPicker();
  else if (onboardingOpen()) return true;
  else if (!$('overlay').hidden) closeDialog();
  else if ($('app').classList.contains('tree-open')) closeTree();
  else if ($('app').classList.contains('rail-open')) rail(false);
  else if (document.activeElement === $('draft')) $('draft').blur();
  else return false;
  return true;
}

KaipiLocale.initStatic($('app'));
bindStore(snapshotReceived, mutationChanged, disconnected);
bindDialog(back);
bindTurns(turnStarted, disconnected);
bindMessages(inspectNode, exploreFrom);
bindComposer();
bindSessions();
bindTree();
bindPreferences(render);
bindProviders();
bindUpdates();
bindFiles();
updateOnboarding();
renderEngineStatus();
bindNavigation(closeTree);
bindBridge(receive, back);
