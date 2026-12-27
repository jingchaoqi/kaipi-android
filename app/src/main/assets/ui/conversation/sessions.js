import { $, uiText, uiHtml, icon, esc, fail } from '../components/ui.js';
import { state, changing, mutate } from '../store.js';
import { showDialog, closeDialog, bindDialogForm } from '../components/dialog.js';
import { rail } from '../navigation.js';
import { busy } from './turn.js';
export function renderSessions() {
  if (!state) return;
  const query = $('session-search').value.trim().toLowerCase();
  const sessions = state.sessions.filter((s) => s.name.toLowerCase().includes(query));
  $('session-count').textContent = state.sessions.length;
  $('sessions').innerHTML = sessions.length
    ? sessions
        .map(
          (s) =>
            `<button class="session-item ${s.current ? 'active' : ''}" data-session="${esc(s.id)}" ${busy() || s.unavailable ? 'disabled' : ''} ${s.current ? 'aria-current="page"' : ''}>${icon('chat')}<span>${s.unavailable ? uiText('暂时无法读取对话') + ' · ' + esc(s.id) : esc(s.name || uiText('新的对话'))}</span><small>${s.turns || ''}</small></button>`
        )
        .join('')
    : `<p class="session-empty">${query ? uiText('没有找到这个对话') : uiText('新的思路，会留在这里。')}</p>`;
}

function renameDialog() {
  if (!state || busy()) return;
  showDialog(
    uiText('给这段思路起个名字'),
    uiHtml`<form id="rename-form" novalidate><label class="field">对话名称<input id="rename-input" value="${esc(state.name || '')}" maxlength="80" required></label><div id="dialog-error" class="error-message" role="alert"></div><div class="dialog-footer"><button id="cancel" type="button" class="button">取消</button><button type="submit" class="button primary">保存名称</button></div></form>`
  );
  $('cancel').onclick = closeDialog;
  bindDialogForm($('rename-form'), () => mutate('rename', { name: $('rename-input').value }));
}

export function bindSessions() {
  $('new-chat').onclick = async () => {
    try {
      if (busy() || changing) return;
      await mutate('new');
      rail(false);
      $('draft').focus();
    } catch (error) {
      fail(error);
    }
  };
  $('session-search').oninput = renderSessions;
  $('sessions').onclick = async (event) => {
    const button = event.target.closest('[data-session]');
    if (!button) return;
    try {
      if (busy() || changing) return;
      await mutate('resume', { id: button.dataset.session });
      rail(false);
    } catch (error) {
      fail(error);
    }
  };
  $('rename').onclick = renameDialog;
}
