import { $, uiHtml, icon, esc, fail } from './ui.js';

let dialogFocus = null;
export function onboardingOpen() {
  return $('overlay').classList.contains('onboarding-overlay');
}

function nestedOpen() {
  return !$('file-delete-overlay').hidden;
}

export function showDialog(title, html, wide = false) {
  if (onboardingOpen() || nestedOpen()) return;
  lastDialogFocus();
  $('overlay').hidden = false;
  $('dialog').className = 'dialog' + (wide ? ' wide' : '');
  $('dialog').innerHTML =
    uiHtml`<div class="dialog-header"><h2 id="dialog-title">${esc(title)}</h2><button id="dialog-close" class="icon-button" aria-label="关闭对话框">${icon('close')}</button></div>${html}`;
  $('dialog-close').onclick = closeDialog;
  $('dialog').scrollTop = 0;
  $('app').inert = true;
  requestAnimationFrame(() => {
    if ($('overlay').hidden || nestedOpen()) return;
    const input = $('dialog').querySelector('input:not([type=radio]),textarea');
    const target = input?.offsetParent ? input : $('dialog');
    target.focus({ preventScroll: true });
  });
}

export function lastDialogFocus() {
  if ($('overlay').hidden) dialogFocus = document.activeElement;
}

export function closeDialog() {
  if (onboardingOpen() || nestedOpen()) return;
  $('overlay').hidden = true;
  $('dialog').textContent = '';
  $('app').inert = false;
  if (dialogFocus?.isConnected) dialogFocus.focus({ preventScroll: true });
  dialogFocus = null;
}

// The user can leave a sheet while a native request is pending.
// A late result belongs to the original control, never to its replacement.
export async function runDialogAction(button, action) {
  if (button.disabled) return;
  button.disabled = true;
  try {
    await action();
    if (button.isConnected) closeDialog();
  } catch (error) {
    if (!button.isConnected || !$('dialog-error')) fail(error);
    else $('dialog-error').textContent = error.message;
    button.disabled = false;
  }
}

export function bindDialogForm(form, action) {
  form.onsubmit = (event) => {
    event.preventDefault();
    const button = event.submitter || form.querySelector('[type=submit]');
    runDialogAction(button, () => action(new FormData(form)));
  };
}

export function confirmDialog(title, description, label, action, danger = false) {
  showDialog(
    title,
    uiHtml`<p class="dialog-description">${esc(description)}</p><div id="dialog-error" class="error-message" role="alert"></div><div class="dialog-footer"><button id="cancel" class="button">取消</button><button id="confirm" class="button ${danger ? 'danger' : 'primary'}">${esc(label)}</button></div>`
  );
  $('cancel').onclick = closeDialog;
  $('confirm').onclick = (event) => runDialogAction(event.currentTarget, action);
}

export function bindDialog(back) {
  $('overlay').onclick = (event) => {
    if (event.target === $('overlay')) closeDialog();
  };
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      back();
    }
    if (event.key === 'Tab' && !$('overlay').hidden) {
      const surface = nestedOpen() ? $('file-delete-dialog') : $('dialog');
      const focusable = [
        ...surface.querySelectorAll('button:not(:disabled),input:not(:disabled),textarea,select,a[href]'),
      ].filter((node) => node.offsetParent !== null);
      const first = focusable[0],
        last = focusable[focusable.length - 1];
      if (!first) {
        event.preventDefault();
        surface.focus({ preventScroll: true });
      } else if (!surface.contains(document.activeElement)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && (document.activeElement === first || document.activeElement === surface)) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    }
  });
}
