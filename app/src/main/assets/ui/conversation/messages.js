import { showFiles, detachFiles } from './attachments.js';
import { updateStreamContent } from './stream.js';
import { retryLatest } from './composer.js';
import { $, uiText, uiHtml, icon, esc, brandImage, copy } from '../components/ui.js';
import { connected } from '../bridge.js';
import { state, changing } from '../store.js';
import { busy, live, unfinishedAttempt } from './turn.js';

const M = window.KaipiModel;
const markdown = window.KaipiRender.markdown;
export function nearBottom() {
  return $('scroll').scrollHeight - $('scroll').scrollTop - $('scroll').clientHeight < 100;
}

export function scrollBottom(smooth = true) {
  const animate = smooth && !matchMedia('(prefers-reduced-motion: reduce)').matches;
  requestAnimationFrame(() => {
    $('scroll').scrollTo({ top: $('scroll').scrollHeight, behavior: animate ? 'smooth' : 'auto' });
  });
}

export function contentHTML(content, running = false) {
  let html = '';
  for (let i = 0; i < content.length; i++) {
    const item = content[i];
    if (item.kind === 'text') html += `<div class="markdown">${markdown(item.text)}</div>`;
    else if (item.kind === 'cmd') {
      const output = content[i + 1]?.kind === 'out' ? content[++i].text : running ? uiText('执行中…') : null;
      const shown = output == null ? uiText('未收到执行结果') : output || uiText('无输出');
      html += `<details class="tool"><summary>${icon('code')}<code>${esc(item.text)}</code>${icon('down')}</summary><pre>${esc(shown)}</pre></details>`;
    }
  }
  return html;
}

function assistantMeta(label, id) {
  return `<div class="assistant-meta"><span class="assistant-mark">${brandImage()}</span><strong>kaipi</strong>${id ? `<button class="node-link" data-node="${esc(id)}">${esc(label)} ${icon('tree')}</button>` : uiText('<span class="soft-label">正在思考</span>')}</div>`;
}

function retryControl(attempt, prominent = false) {
  if (!state.retryable || attempt.id !== state.latest_attempt?.id) return '';
  const buttonClass = prominent ? 'retry-button' : 'icon-button';
  return `<button type="button" data-retry-turn="${esc(attempt.id)}" class="${buttonClass}"
    ${!connected || busy() ? 'disabled' : ''} aria-label="${uiText('重新运行上一轮')}"
    title="${uiText('使用当前模型重新运行上一轮')}">${icon('refresh')}${prominent ? uiText('重试') : ''}</button>`;
}

function question(text) {
  return `<div class="turn-question"><div class="question-bubble">${esc(text)}</div></div>`;
}

function unfinishedHTML(attempt) {
  let note = '可以从原始问题重新运行，旧尝试保留在树中。';
  if (!state.retryable) note = '当前状态无法重试，可在树中查看此轮。';
  else if (attempt.command_started) note = '本轮已开始执行命令。重试前请检查工作区，避免重复操作。';
  const attachment = attempt.attachments
    ? `<span class="retry-attachment">${icon('paperclip')}${uiText('原附件会一并恢复。')}</span>`
    : '';
  const error = state.turn_error
    ? `<details class="retry-details"><summary>${uiText('查看原因')}</summary><pre>${esc(uiText(state.turn_error))}</pre></details>`
    : '';
  const output = attempt.content.length
    ? `<details class="retry-details"><summary>${uiText('查看本次输出')}</summary>${contentHTML(attempt.content)}</details>`
    : '';
  return `<article class="turn unfinished-turn" data-turn="${esc(attempt.id)}">
    ${question(attempt.input || uiText('未完成的请求'))}
    ${assistantMeta(attempt.label, attempt.id)}
    <div class="retry-panel" role="status">
      <div class="retry-heading">${icon('refresh')}<strong>${uiText('这轮未完成')}</strong></div>
      <p>${uiText(note)}</p>
      ${attachment}${error}${output}
      <div class="retry-footer">
        ${retryControl(attempt, true)}
        <span class="retry-model">${state.configured ? uiText('当前模型') + ' · ' + esc(state.status.model) : uiText('选择模型')}</span>
        <button type="button" class="retry-tree icon-button" data-node="${esc(attempt.id)}"
          aria-label="${uiText('在上下文树中查看')}">${icon('tree')}</button>
      </div>
    </div>
  </article>`;
}

function historyFooter(turn, retry) {
  const id = esc(turn.id);
  const aborted =
    turn.status === 'aborted' ? uiText('<div class="turn-aborted">此轮未完成，不进入后续上下文。</div>') : '';
  const cost = turn.cost > 0 ? ` · $${turn.cost.toFixed(4)}` : '';
  return uiHtml`${aborted}
    <div class="turn-actions">
      <button class="icon-button" data-copy-turn="${id}" aria-label="复制回答">${icon('copy')}</button>
      ${retry}
      <button class="icon-button" data-branch="${id}" aria-label="从这里探索">${icon('branch')}</button>
      <button class="icon-button" data-node="${id}" aria-label="在上下文树中查看">${icon('tree')}</button>
      <span class="turn-cost">${M.tokens(M.usageTotal(turn.usage))} tokens${cost}</span>
    </div>`;
}

function historyHTML(turn, retry) {
  return `<article class="turn" data-turn="${esc(turn.id)}">
    ${question(turn.input)}
    ${assistantMeta(turn.label, turn.id)}
    <div class="turn-content">${contentHTML(turn.content)}</div>
    ${historyFooter(turn, retry)}
  </article>`;
}

function finishLive(element, turn, retry) {
  // The terminal snapshot can arrive before the last animation frame. Reconcile
  // it in place rather than detaching the user's selection on completion.
  detachFiles(element);
  element.removeAttribute('id');
  element.dataset.turn = turn.id;
  element.querySelector('.turn-question').outerHTML = question(turn.input);
  element.querySelector('.assistant-meta').outerHTML = assistantMeta(turn.label, turn.id);
  const body = element.querySelector('.live-content');
  body.className = 'turn-content';
  updateStreamContent(body, contentHTML(turn.content));
  decorateCode(body);
  element.querySelector('.live-phase').outerHTML = historyFooter(turn, retry);
  showFiles(element, turn.files, turn.id);
}

// A path change usually shares a long prefix with the previous conversation.
// Keep those DOM nodes, including selections, code scroll and individual tool disclosures.
let historyRows = [];
let liveRow = null;

function sameTurn(a, b) {
  return (
    a === b ||
    (a.id === b.id &&
      a.label === b.label &&
      a.status === b.status &&
      a.input === b.input &&
      a.cost === b.cost &&
      JSON.stringify(a.files) === JSON.stringify(b.files) &&
      M.usageTotal(a.usage) === M.usageTotal(b.usage) &&
      a.content.length === b.content.length &&
      a.content.every((part, i) => part.kind === b.content[i].kind && part.text === b.content[i].text))
  );
}

function appendRow(html, previous) {
  $('messages').insertAdjacentHTML('beforeend', html);
  const element = $('messages').lastElementChild;
  decorateCode(element);
  if (previous) {
    const tools = previous.querySelectorAll('.tool');
    element.querySelectorAll('.tool').forEach((tool, i) => {
      if (tools[i]?.open) tool.open = true;
    });
  }
  return element;
}

export function renderHistory() {
  const language = document.documentElement.lang;
  const turns = state.history.filter((turn) => turn.id !== live?.retryTarget);
  const messages = $('messages');
  let keep = 0;
  while (keep < turns.length && keep < historyRows.length) {
    const row = historyRows[keep];
    const turn = turns[keep];
    if (row.language !== language || !sameTurn(row.turn, turn)) break;
    const retry = retryControl(turn);
    if (retry !== row.retry) {
      row.element.querySelector('[data-retry-turn]')?.remove();
      row.element.querySelector('[data-copy-turn]').insertAdjacentHTML('afterend', retry);
      row.retry = retry;
    }
    row.turn = turn;
    keep++;
  }
  if (liveRow?.turn.nodeId && liveRow.element === messages.children[keep] && turns[keep]?.id === liveRow.turn.nodeId) {
    const turn = turns[keep];
    const retry = retryControl(turn);
    const element = liveRow.element;
    finishLive(element, turn, retry);
    historyRows[keep++] = { element, turn, language, retry };
  }
  while (messages.childElementCount > keep) {
    detachFiles(messages.lastElementChild);
    messages.lastElementChild.remove();
  }
  const previousLive = liveRow;
  liveRow = null;
  for (let i = keep; i < turns.length; i++) {
    const turn = turns[i];
    const retry = retryControl(turn);
    const prior = historyRows[i];
    const previous =
      prior?.turn.id === turn.id
        ? prior.element
        : previousLive?.turn.nodeId === turn.id
          ? previousLive.element
          : null;
    const element = appendRow(historyHTML(turn, retry), previous);
    showFiles(element, turn.files, turn.id);
    historyRows[i] = { element, turn, language, retry };
  }
  historyRows.length = turns.length;
  const unfinished = unfinishedAttempt();
  if (unfinished) showFiles(appendRow(unfinishedHTML(unfinished)), unfinished.files, unfinished.id);
  if (live) renderLive();
}

export function decorateCode(parent) {
  parent.querySelectorAll('.markdown pre').forEach((pre) => {
    if (pre.querySelector('.copy-code')) return;
    const button = document.createElement('button');
    button.className = 'copy-code';
    button.setAttribute('aria-label', uiText('复制代码'));
    button.innerHTML = icon('copy');
    button.onclick = () => copy(pre.querySelector('code')?.textContent || '');
    pre.prepend(button);
  });
}

export function renderLive() {
  if (!live) return;
  const follow = nearBottom();
  if (!liveRow) {
    const element = appendRow(`<article id="live-turn" class="turn">
      ${question(live.text)}${assistantMeta('', '')}
      <div class="live-content"></div>
      <div class="live-phase" role="status">
        ${connected ? '<span class="pulse-dot"></span>' : ''}
        <span class="${connected ? 'busy-shimmer' : ''}"></span>
      </div>
    </article>`);
    showFiles(element, live.files, live.fileNodeId);
    liveRow = { element, turn: live, rendered: 0 };
  }
  const article = liveRow.element;
  const bubble = article.querySelector('.question-bubble');
  if (bubble.textContent !== live.text) bubble.textContent = live.text;
  const phase = article.querySelector('.live-phase span:last-child');
  const label = live.phase || uiText('正在思考…');
  if (phase.textContent !== label) phase.textContent = label;
  const body = article.querySelector('.live-content');
  article.querySelector('.soft-label').hidden = !!(live.partial || live.content.length);
  while (liveRow.rendered < live.content.length) {
    const part = live.content[liveRow.rendered++];
    if (liveRow.preview) {
      const preview = liveRow.preview;
      const partial = liveRow.partial;
      liveRow.preview = null;
      liveRow.partial = '';
      if (part.kind === 'text') {
        if (part.text !== partial) {
          updateStreamContent(preview, markdown(part.text));
          decorateCode(preview);
        }
        continue;
      }
      preview.remove();
    }
    if (part.kind === 'out') {
      const output = body.lastElementChild?.querySelector('pre');
      if (output && body.lastElementChild.matches('.tool'))
        output.textContent = part.text || uiText('无输出');
    } else {
      body.insertAdjacentHTML('beforeend', contentHTML([part], true));
      if (part.kind === 'text') decorateCode(body.lastElementChild);
    }
  }
  if (live.partial && live.partial !== liveRow.partial) {
    if (!liveRow.preview) {
      liveRow.preview = document.createElement('div');
      liveRow.preview.className = 'markdown';
      body.append(liveRow.preview);
    }
    liveRow.partial = live.partial;
    updateStreamContent(liveRow.preview, markdown(live.partial));
    decorateCode(liveRow.preview);
  }
  if (follow) scrollBottom(false);
}

export function bindMessages(inspectNode, exploreFrom) {
  $('messages').onclick = async (event) => {
    const retry = event.target.closest('[data-retry-turn]');
    if (retry && !retry.disabled) {
      if (retry.dataset.retryTurn === state.latest_attempt?.id) await retryLatest();
      return;
    }
    const node = event.target.closest('[data-node]'),
      branch = event.target.closest('[data-branch]'),
      copyTurn = event.target.closest('[data-copy-turn]');
    if (node) inspectNode(node.dataset.node);
    if (branch && !busy() && !changing) {
      await exploreFrom(branch.dataset.branch);
    }
    if (copyTurn) {
      const turn = state.history.find((t) => t.id === copyTurn.dataset.copyTurn);
      if (turn)
        copy(
          turn.content
            .filter((c) => c.kind === 'text')
            .map((c) => c.text)
            .join('\n\n')
        );
    }
  };
  const scroll = $('scroll');
  let following = true;
  scroll.onscroll = () => {
    following = nearBottom();
    $('jump-bottom').hidden = following || !$('welcome').hidden;
  };
  // The IME and multiline drafts resize the viewport without firing a scroll event.
  new ResizeObserver(() => {
    if (following && $('welcome').hidden) scroll.scrollTop = scroll.scrollHeight;
    scroll.onscroll();
  }).observe(scroll);
  $('jump-bottom').onclick = () => scrollBottom();
}
