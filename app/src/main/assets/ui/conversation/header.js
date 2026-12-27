import { $, uiText, uiHtml, icon, esc } from '../components/ui.js';
import { state } from '../store.js';
import { live, busy } from './turn.js';

const M = window.KaipiModel;
export function renderHeader() {
  const status = state.status || {};
  $('provider-reminder').textContent = uiText(state.has_models ? '请先选择可用的模型。' : '首次对话前连接模型');
  $('model-picker').innerHTML =
    `<span>${esc(state.configured ? status.model : uiText('选择模型'))}</span>${icon('down')}`;
  $('node-count').textContent = state.nodes.length;
  $('tree-total').textContent = String(state.nodes.length).padStart(2, '0');
  const empty = !state.nodes.length;
  $('conversation-heading').hidden = empty;
  $('chat-title').textContent = state.name || uiText('新的对话');
  const path = M.lineage(state.nodes, state.leaf);
  $('chat-subtitle').textContent =
    uiHtml`${path.length} 个节点在当前路径上 · ${state.nodes.length > path.length ? uiHtml`${state.nodes.length - path.length} 个节点留在分支上` : uiText('为思路留出更多空间')}`;
  // The chip describes the current node. The composer toggle is for the next turn.
  const onTrunk = state.leaf === state.trunk;
  const node = state.nodes.find((n) => n.id === state.leaf);
  $('cursor-chip').classList.toggle('exploring', !onTrunk);
  $('cursor-chip').innerHTML =
    `<span class="status-dot"></span><span>${node ? `${esc(node.label)} · ${onTrunk ? uiText('主干') : uiText('探索分支')}` : uiText('新的起点')}</span>${icon('down')}`;
  $('context-size').textContent = `${uiText(state.compacted ? '已压缩上下文' : '当前上下文')} ${M.tokens(state.burden)} tokens`;
  $('spend').textContent =
    state.cost > 0 ? uiHtml`累计 $${Number(state.cost).toFixed(4)}` : uiText('kaipi · 本地运行');
  $('new-chat').disabled = busy();
  $('rename').disabled = busy();
  $('welcome').hidden = !empty || !!live;
}
