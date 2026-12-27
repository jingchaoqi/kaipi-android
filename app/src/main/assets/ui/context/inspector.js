import { $, uiText, uiHtml, icon, esc, toast, fail } from '../components/ui.js';
import { showDialog, closeDialog, confirmDialog, bindDialogForm } from '../components/dialog.js';
import { connected, request } from '../bridge.js';
import { state, changing, mutate } from '../store.js';
import { explore, setExplore, retryLatest } from '../conversation/composer.js';
import { contentHTML, decorateCode } from '../conversation/messages.js';
import { busy } from '../conversation/turn.js';

const M = window.KaipiModel;
const markdown = window.KaipiRender.markdown;

export function showInspector(id, deselect) {
  const n = state.nodes.find((n) => n.id === id);
  if (!n) {
    $('inspector').hidden = true;
    return;
  }
  const label =
    n.status === 'live'
      ? uiText(id === state.trunk ? '主干' : '探索节点')
      : uiText(n.status === 'archived' ? '已归档' : '不进入上下文');
  const disabled = n.status !== 'live' || busy() ? 'disabled' : '';
  const staged = state.pending.some((edge) => edge.src_id === id);
  const canArchive = !busy() && ['live', 'archived'].includes(n.status);
  const archive = n.status === 'archived' ? 'restore' : 'archive';
  const retry =
    state.retryable && id === state.latest_attempt?.id
      ? `<button class="primary" data-node-action="retry" ${!connected || busy() ? 'disabled' : ''}>${icon('refresh')}${uiText('重新运行上一轮')}</button>`
      : '';
  $('inspector').hidden = false;
  $('inspector').innerHTML = uiHtml`
    <div class="inspector-head">
      <span class="inspector-label">${esc(n.label)}<span>${label}</span></span>
      <button id="inspector-close" class="icon-button" aria-label="关闭节点详情">${icon('close')}</button>
    </div>
    <h3>${esc(n.input || uiText('未完成的回合'))}</h3>
    <div class="inspector-content">
      <div class="markdown">${markdown(n.answer || uiText('这个回合没有保存最终回答。'))}</div>
    </div>
    <div class="inspector-stats">
      <span>${M.tokens(n.ctx)} 上下文 tokens</span>
      <span>${n.cost > 0 ? '$' + n.cost.toFixed(4) : M.tokens(n.own) + ' tokens'}</span>
    </div>
    <div class="node-actions">
      ${retry}
      <button class="primary" data-node-action="go" ${disabled}>${icon('chat')}从这里继续</button>
      <button data-node-action="explore" ${disabled}>${icon('branch')}从这里探索</button>
      <button data-node-action="graft" ${staged ? 'disabled' : disabled}>${icon('graft')}${uiText(staged ? '已加入待嫁接列表' : '嫁接到当前上下文')}</button>
      <button data-node-action="pin" ${disabled}>${icon('pin')}设为主干</button>
    </div>
    <div class="secondary-actions">
      <button data-node-action="detail">${icon('more')}完整内容</button>
      <button data-node-action="${archive}" ${canArchive ? '' : 'disabled'}>${icon('archive')}${uiText(archive === 'archive' ? '归档分支' : '恢复分支')}</button>
    </div>`;
  $('inspector-close').onclick = deselect;
}

async function inspectorRequest(op, id) {
  const owner = $('inspector-close');
  const result = await request(op, { id });
  if (
    owner?.isConnected &&
    !$('inspector').hidden &&
    $('app').classList.contains('tree-open') &&
    $('overlay').hidden
  )
    return result;
}

export async function nodeAction(action, id, closeTree) {
  if (action !== 'detail' && (busy() || changing)) return;
  try {
    if (action === 'go' || action === 'explore') {
      await mutate('go', { id });
      setExplore(action === 'explore');
      closeTree();
      $('draft').focus();
      toast(
        explore ? uiText('在这里开启探索，主干保持原位。') : uiText('已切换上下文，工作区文件保持原样。')
      );
    } else if (action === 'retry') {
      if (id === state.latest_attempt?.id) {
        closeTree();
        await retryLatest();
      }
    } else if (action === 'graft') graftDialog(id);
    else if (action === 'pin')
      confirmDialog(
        uiText('把这条思路设为主干？'),
        uiText('下一次输入将从这个节点继续，主干可以修改工作区文件。已有的对话和其他分支会保留。'),
        uiText('设为主干'),
        async () => {
          await mutate('pin', { id });
          setExplore(false);
          toast(uiText('已设为主干。'));
        }
      );
    else if (action === 'archive')
      confirmDialog(
        uiText('归档这条分支？'),
        uiText('该节点及其子节点将移出上下文。历史和费用记录保留，随时可以恢复。'),
        uiText('归档分支'),
        () => mutate('archive', { id }, uiText('分支已归档，可开启「显示归档」找回。'))
      );
    else if (action === 'restore') await mutate('restore', { id }, uiText('分支已恢复。'));
    else if (action === 'detail') {
      const detail = await inspectorRequest('node', id);
      if (!detail) return;
      showDialog(
        uiText('节点内容'),
        `<p class="dialog-description">${esc(detail.input)}</p>${contentHTML(detail.content)}`,
        true
      );
      decorateCode($('dialog'));
    }
  } catch (error) {
    fail(error);
  }
}

async function graftDialog(id) {
  try {
    const preview = await inspectorRequest('preview', id);
    if (!preview) return;
    const label = state.nodes.find((n) => n.id === id)?.label || '';
    showDialog(
      uiText('把发现带回当前思路'),
      uiHtml`<p class="dialog-description">将 ${esc(label)} 的内容带入下一回合。原分支会保留，历史内容不会改写。</p><form id="graft-form">${[
        ['leaf', uiText('问答'), uiText('只带入这个节点的问题与最终回答。')],
        ['leaf+summary', uiText('问答与路径摘要'), uiText('保留发现，以及通往发现的必要背景。')],
        ['branch', uiText('整条分支'), uiText('带入公共祖先之后的全部问答，省略工具输出。')],
      ]
        .map(
          ([value, title, desc]) =>
            `<label class="choice"><input type="radio" name="depth" value="${value}" ${value === 'leaf+summary' ? 'checked' : ''}><span>${title}<small>${desc}</small></span><em>${M.tokens(preview.sizes[value])} tokens</em></label>`
        )
        .join(
          ''
        )}<div id="dialog-error" class="error-message" role="alert"></div><div class="dialog-footer"><button type="button" id="cancel" class="button">取消</button><button class="button primary" type="submit">${icon('graft')}添加嫁接</button></div></form>`
    );
    $('cancel').onclick = closeDialog;
    bindDialogForm($('graft-form'), (data) =>
      mutate('graft', { id, depth: data.get('depth') }, uiText('发现已加入下一回合的上下文。'))
    );
  } catch (error) {
    fail(error);
  }
}
