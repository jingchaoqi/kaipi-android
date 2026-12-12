export { uiHtml, uiText };
export const $ = (id) => document.getElementById(id);
const { text: uiText, html: uiHtml } = window.KaipiLocale;
export const icon = (name) => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
export const esc = (value) =>
  String(value == null ? '' : value).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );

let toastTimer;
export function hideToast() {
  clearTimeout(toastTimer);
  $('toast').hidden = true;
}

export function toast(text) {
  text = uiText(text);
  clearTimeout(toastTimer);
  $('toast').textContent = text;
  $('toast').hidden = false;
  toastTimer = setTimeout(() => {
    $('toast').hidden = true;
  }, 4200);
}

export function fail(error) {
  toast(error.message || String(error));
}

export function brandImage() {
  return '<span class="official-mark"><img class="official-light" src="kaipi-logo.svg" alt=""><img class="official-dark" src="kaipi-logo-dark.svg" alt=""></span>';
}

export async function copy(text) {
  try {
    if (window.Native?.copy) Native.copy(text);
    else await navigator.clipboard.writeText(text);
    toast(uiText('已复制。'));
  } catch {
    toast(uiText('复制暂不可用。'));
  }
}
