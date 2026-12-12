import { $, icon, esc, uiHtml, uiText } from '../components/ui.js';
import { state } from '../store.js';
import { compactPanels, rail } from '../navigation.js';
import { showInspector, nodeAction } from './inspector.js';

const M = window.KaipiModel;

let selected = null;
let zoom = 1;
let treeLayout = null;
let pointerPan = null;
let centerTimer;
const collapsed = new Set();
export function closeTree() {
  tree(false);
}

function deselect() {
  selected = null;
  $('inspector').hidden = true;
  const button = $('tree-stage').querySelector('.tree-node.selected');
  button?.classList.remove('selected');
  button?.setAttribute('aria-pressed', 'false');
}

export function refreshTree(changed = false) {
  if (changed) {
    deselect();
    collapsed.clear();
  }
  if (!$('app').classList.contains('tree-open')) return;
  renderTree();
  if (selected) showInspector(selected, deselect);
}

function revealPath(id) {
  for (const node of M.lineage(state.nodes, id)) {
    if (node.id !== id) collapsed.delete(node.id);
  }
}

export function inspectNode(id) {
  revealPath(id);
  selected = id;
  if (!$('app').classList.contains('tree-open')) tree(true);
  else refreshTree();
  $('inspector').scrollTop = 0;
  centerNode(id);
}

export function exploreFrom(id) {
  selected = id;
  return nodeAction('explore', id, closeTree);
}

function tree(open) {
  clearTimeout(centerTimer);
  $('app').classList.toggle('tree-open', open);
  $('tree-toggle').setAttribute('aria-expanded', String(open));
  $('context-panel').inert = !open;
  if (open) {
    if (compactPanels.matches) rail(false);
    refreshTree();
    centerTimer = setTimeout(() => {
      if (selected) centerNode(selected);
      else if (state?.leaf) centerNode(state.leaf);
    }, 370);
    $('tree-close').focus({ preventScroll: true });
  } else {
    $('tree-toggle').focus({ preventScroll: true });
  }
}

function renderTree() {
  if (!state) return;
  treeLayout = M.layoutTree(state.nodes, state.trunk, collapsed, $('show-archived').checked);
  const { positions, trunkIds, width, height } = treeLayout;
  // Filtering or folding a branch must also retire its hidden node's actions.
  if (selected && !positions.has(selected)) deselect();
  $('zoom-level').textContent = Math.round(zoom * 100) + '%';
  const scaledWidth = width * zoom,
    scaledHeight = height * zoom;
  const stage = $('tree-stage');
  stage.style.width = scaledWidth + 'px';
  stage.style.height = scaledHeight + 'px';
  $('tree-empty').hidden = positions.size > 0;
  if (!positions.size) {
    stage.innerHTML = '';
    return;
  }
  let edges = '';
  for (const [id, p] of positions) {
    const parent = positions.get(p.node.parent_id);
    if (parent) {
      const x1 = (parent.x + 85) * zoom,
        y1 = (parent.y + 83) * zoom,
        x2 = (p.x + 85) * zoom,
        y2 = p.y * zoom,
        mid = (y1 + y2) / 2;
      edges += `<path class="tree-edge ${trunkIds.has(id) && trunkIds.has(parent.node.id) ? 'trunk' : ''}" d="M${x1},${y1} C${x1},${mid} ${x2},${mid} ${x2},${y2}"/>`;
    }
  }
  for (const edge of state.edges) {
    const src = positions.get(edge.src_id),
      dst = positions.get(edge.dst_id);
    if (src && dst) {
      const x1 = (src.x + 170) * zoom,
        y1 = (src.y + 42) * zoom,
        x2 = (dst.x + 170) * zoom,
        y2 = (dst.y + 42) * zoom,
        curve = Math.max(x1, x2) + 40 * zoom;
      edges += `<path class="tree-edge reference" d="M${x1},${y1} C${curve},${y1} ${curve},${y2} ${x2},${y2}"/>`;
    }
  }
  stage.innerHTML =
    `<svg aria-hidden="true">${edges}</svg>` +
    [...positions].map(([id, position]) => nodeHTML(id, position, trunkIds.has(id))).join('');
}

function nodeHTML(id, { node, x, y, children }, onTrunk) {
  const current = id === state.leaf;
  const classes = [
    'tree-node',
    current && 'current',
    selected === id && 'selected',
    !onTrunk && 'off-trunk',
    node.status,
  ];
  const status =
    node.status === 'archived'
      ? '已归档'
      : node.status === 'aborted'
        ? '未完成'
        : onTrunk
          ? '主干路径'
          : '探索';
  const badge =
    id === state.trunk
      ? uiHtml`<span class="node-pin">${icon('pin')}主干</span>`
      : `<span>${uiText(status)}</span>`;
  const cost = node.grafts.length ? uiHtml`↳ ${node.grafts.length} 嫁接` : M.tokens(node.own) + ' tokens';
  const action = collapsed.has(id) ? uiText('展开') : uiText('折叠');
  const toggle = children
    ? uiHtml`<button class="node-collapse" data-collapse="${esc(id)}"
    aria-label="${action} ${esc(node.label)} 的子节点">${collapsed.has(id) ? '+' + children : '−'}</button>`
    : '';
  return `<div style="position:absolute;left:${x * zoom}px;top:${y * zoom}px;transform:scale(${zoom});transform-origin:0 0;width:170px;height:83px">
    <button class="${esc(classes.filter(Boolean).join(' '))}" data-tree-node="${esc(id)}"
      aria-label="${esc(node.label)} ${esc(node.input)}${current ? uiText('，当前位置') : ''}" aria-pressed="${selected === id}">
      <span class="tree-node-top"><span class="node-number">${esc(node.label)}</span>${badge}</span>
      <span class="tree-node-title">${esc(node.input || uiText('未完成的回合'))}</span>
      <span class="tree-node-bottom"><span>${M.tokens(node.ctx)} ctx</span>${current ? uiText('<span class="node-current">你在这里</span>') : `<span>${cost}</span>`}</span>
    </button>${toggle}
  </div>`;
}

function scrollTree(left, top) {
  const behavior = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
  $('tree-viewport').scrollTo({ left, top, behavior });
}

function centerNode(id) {
  const position = treeLayout?.positions.get(id);
  if (!position) return;
  scrollTree(
    (position.x + 85) * zoom - $('tree-viewport').clientWidth / 2,
    (position.y + 42) * zoom - $('tree-viewport').clientHeight / 2
  );
}

function zoomBy(delta) {
  if (!treeLayout?.positions.size) return;
  clearTimeout(centerTimer);
  const view = $('tree-viewport');
  const x = view.clientWidth / 2;
  const y = view.clientHeight / 2;
  const next = Math.max(0.4, Math.min(1.6, zoom + delta));
  const ratio = next / zoom;
  const left = (view.scrollLeft + x) * ratio - x;
  const top = (view.scrollTop + y) * ratio - y;
  zoom = next;
  renderTree();
  view.scrollTo(left, top);
}

function fitTree() {
  if (!treeLayout?.positions.size) return;
  clearTimeout(centerTimer);
  zoom = Math.max(
    0.45,
    Math.min(
      1,
      ($('tree-viewport').clientWidth - 20) / treeLayout.width,
      ($('tree-viewport').clientHeight - 20) / treeLayout.height
    )
  );
  renderTree();
  scrollTree(0, 0);
}

export function bindTree() {
  $('tree-toggle').onclick = () => tree(!$('app').classList.contains('tree-open'));
  $('tree-close').onclick = () => tree(false);
  $('welcome-tree').onclick = () => tree(true);
  $('cursor-chip').onclick = () => {
    if (state?.leaf) inspectNode(state.leaf);
    else tree(true);
  };
  $('tree-stage').onclick = (event) => {
    const button = event.target.closest('[data-tree-node]'),
      collapse = event.target.closest('[data-collapse]');
    if (button) inspectNode(button.dataset.treeNode);
    if (collapse) {
      const id = collapse.dataset.collapse;
      collapsed.has(id) ? collapsed.delete(id) : collapsed.add(id);
      renderTree();
    }
  };
  $('inspector').onclick = (event) => {
    const button = event.target.closest('[data-node-action]');
    if (button && !button.disabled && selected) nodeAction(button.dataset.nodeAction, selected, closeTree);
  };
  $('zoom-out').onclick = () => zoomBy(-0.15);
  $('zoom-in').onclick = () => zoomBy(0.15);
  $('tree-fit').onclick = fitTree;
  $('tree-current').onclick = () => {
    if (state?.leaf) {
      clearTimeout(centerTimer);
      revealPath(state.leaf);
      renderTree();
      centerNode(state.leaf);
    }
  };
  $('show-archived').onchange = renderTree;
  $('tree-viewport').addEventListener('pointerdown', (event) => {
    clearTimeout(centerTimer);
    if (event.pointerType !== 'mouse' || event.target.closest('button')) return;
    pointerPan = {
      x: event.clientX,
      y: event.clientY,
      left: $('tree-viewport').scrollLeft,
      top: $('tree-viewport').scrollTop,
    };
    $('tree-viewport').setPointerCapture(event.pointerId);
  });
  $('tree-viewport').addEventListener('pointermove', (event) => {
    if (pointerPan) {
      $('tree-viewport').scrollLeft = pointerPan.left - event.clientX + pointerPan.x;
      $('tree-viewport').scrollTop = pointerPan.top - event.clientY + pointerPan.y;
    }
  });
  $('tree-viewport').addEventListener('pointerup', () => {
    pointerPan = null;
  });
  $('tree-viewport').addEventListener('pointercancel', () => {
    pointerPan = null;
  });
}
