import { wireFiles } from './attachments.js';
import { connected, request } from '../bridge.js';
import { state, changing, acceptSnapshot } from '../store.js';

import { uiText, toast, fail } from '../components/ui.js';

// One object owns both the pending request and the live view. Its identity
// protects a later turn from a late acknowledgement or a failed status query.
export let live = null;
let onStart, onDisconnect;
export function bindTurns(start, disconnect) {
  onStart = start;
  onDisconnect = disconnect;
}

export function busy() {
  return live !== null;
}

function accepted() {
  const commit = live?.commit;
  if (!commit) return;
  delete live.commit;
  commit();
}

export function syncTurn(changed, source) {
  if (changed || source === 'ready') live = null;
  if (source === 'settled') {
    accepted();
    live = null;
  }
  if (source === 'reconcile') {
    if (state.busy) accepted();
    else live = null;
  }
  if (state.busy && !live) {
    const attempt = state.latest_attempt;
    live = {
      text: attempt?.input || '',
      files: attempt?.files,
      fileNodeId: attempt?.id,
      content: [],
      phase: uiText('任务仍在运行…'),
      retryTarget: attempt && attempt.parent_id !== state.leaf ? state.leaf : null,
    };
  }
}

export function interruptTurn() {
  if (live) {
    delete live.commit;
    live.phase = uiText('连接已中断，请重新连接检查结果。');
  }
}

export function unfinishedAttempt() {
  const attempt = state?.latest_attempt;
  return attempt &&
    !busy() &&
    ['aborted', 'tombstone'].includes(attempt.status) &&
    attempt.parent_id === state.leaf &&
    !state.history.some((t) => t.id === attempt.id)
    ? attempt
    : null;
}

async function submit(op, body, presentation, commit) {
  if (busy() || changing) return;
  const expected = {
    session: state.session,
    leaf: state.leaf,
    active: state.active,
    latest: state.latest_attempt?.id ?? null,
  };
  const ticket = { content: [], ...presentation, commit };
  live = ticket;
  onStart();
  try {
    await request(op, body, expected);
    if (live === ticket) accepted();
  } catch (error) {
    // A lost ACK is ambiguous. Read actual core state once, never resend.
    if (!connected || live !== ticket) return;
    live.phase = uiText('正在确认运行状态…');
    onStart();
    let next;
    try {
      next = await request('state');
    } catch {
      if (connected && live === ticket) onDisconnect(uiText('无法确认运行状态，请重新连接。'));
      return;
    }
    if (live !== ticket) return;
    acceptSnapshot(next, 'reconcile');
    if (!next.busy) throw error;
  }
}

export function sendTurn(body, commit) {
  return submit(
    'turn',
    { ...body, attachments: wireFiles(body.attachments) },
    {
      files: body.attachments,
      text: body.text || body.attachments.map((file) => file.name).join('、'),
      phase: uiText('正在准备上下文'),
    },
    commit
  );
}

export function stopTurn() {
  return request('stop').catch(fail);
}

export function retryTurn(attempt) {
  return submit(
    'retry',
    {},
    {
      text: attempt.input,
      files: attempt.files,
      fileNodeId: attempt.id,
      phase: uiText('正在重新准备上下文'),
      retryTarget: attempt.id,
    }
  );
}

export function turnEvent(event) {
  if (!live) live = { text: '', content: [], phase: '', error: '' };
  switch (event.kind) {
    case 'start':
      if (event.text) live.text = event.text;
      break;
    case 'text_delta':
      live.partial = (live.partial || '') + event.text;
      live.phase = uiText('正在回答');
      break;
    case 'text':
      // Core publishes the full blocks after the stream, including any corrections.
      live.partial = '';
      live.content.push({ kind: 'text', text: event.text });
      break;
    case 'cmd':
      live.partial = '';
      live.content.push({ kind: 'cmd', text: event.text });
      live.phase = uiText('正在执行命令');
      break;
    case 'out':
      live.content.push({ kind: 'out', text: event.text });
      break;
    case 'phase':
      live.phase = uiText(event.text);
      break;
    case 'wait':
      live.phase = event.text;
      break;
    case 'error':
      live.error = event.text;
      live.phase = uiText('正在保存会话');
      break;
    case 'aborted':
      live.nodeId = event.node_id;
      live.error = event.text || '';
      live.phase = uiText('正在保存会话');
      break;
    case 'completed':
      live.nodeId = event.node_id;
      live.phase = uiText('正在整理上下文');
      break;
    case 'guard':
      toast(uiText('探索分支修改了工作区文件。请检查变更后再继续。'));
      break;
    case 'compacted':
      toast(uiText('已压缩历史上下文，原对话仍可查看。'));
      break;
    case 'compact_failed':
      toast(uiText('本次未能压缩历史上下文。'));
      break;
    case 'shortened':
      toast(uiText('上下文空间有限，已缩短发送给模型的工具输出。'));
      break;
    case 'summary_failed':
      toast(uiText('摘要暂不可用，本次将使用节点问答。'));
      break;
    case 'unpriced':
      toast(uiText('这个模型尚无价格记录，费用显示为估算。'));
      break;
  }
}
