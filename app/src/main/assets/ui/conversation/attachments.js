import { $, esc, icon, uiText } from '../components/ui.js';
import { showDialog } from '../components/dialog.js';
import { request } from '../bridge.js';
import { state } from '../store.js';

// Draft thumbnails and display labels never belong to the core request.
export function wireFiles(files) {
  return files.map(({ name, data }) => ({ name, data }));
}

function draftImage(file) {
  // The original file can also be HEIC or a format unsupported by WebView.
  const data = file.data;
  if (data.startsWith('/9j/')) return { type: 'image/jpeg', data };
  if (data.startsWith('iVBOR')) return { type: 'image/png', data };
  if (data.startsWith('UklGR')) return { type: 'image/webp', data };
  if (data.startsWith('R0lGOD')) return { type: 'image/gif', data };
  return { type: 'image/webp', data: file.thumbnail };
}

function imageURL({ type, data }) {
  if (!/^image\/(png|jpeg|webp|gif)$/.test(type) || !data) throw new Error();
  return 'data:' + type + ';base64,' + data;
}

async function preview(name, load) {
  showDialog(name, '<div class="image-preview" role="status"></div>', true);
  const surface = $('dialog').querySelector('.image-preview');
  if (!surface) return;
  $('dialog').classList.add('image-dialog');
  surface.textContent = uiText('正在加载图片…');
  try {
    const image = new Image();
    image.alt = name;
    const source = await load();
    if (!surface.isConnected) return;
    image.src = imageURL(source);
    await image.decode();
    surface.textContent = '';
    surface.append(image);
  } catch {
    surface.textContent = uiText('无法预览这张图片');
  }
}

// Only request small thumbnails for visible turns. A missing thumbnail still
// leaves a usable button that can load the image saved in the conversation.
const visible = new IntersectionObserver((entries) => {
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting || !target.isConnected) continue;
    visible.unobserve(target);
    target.loadThumbnail();
  }
}, { root: $('scroll'), rootMargin: '200px' });

export function detachFiles(row) {
  row.querySelectorAll('.sent-image').forEach((button) => visible.unobserve(button));
}

export function showFiles(row, files, id) {
  if (!files?.length) return;
  const list = document.createElement('div');
  list.className = 'sent-files';
  row.querySelector('.turn-question').prepend(list);
  const session = state.session;
  files.forEach((file, index) => {
    if (file.kind !== 'image') {
      list.insertAdjacentHTML('beforeend',
        `<span class="sent-file">${icon('paperclip')}<span>${esc(file.name || uiText('附件'))}</span></span>`);
      return;
    }
    const name = file.name || uiText('图片') + ' ' + (index + 1);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'sent-image';
    button.setAttribute('aria-label', uiText('预览图片') + ' · ' + name);
    button.title = name;
    button.innerHTML = icon('paperclip');
    list.append(button);
    const saved = (thumbnail) => request('attachment.preview', { session, id, index, thumbnail });
    button.onclick = () => preview(name, () => id ? saved(false) : draftImage(file));
    button.loadThumbnail = async () => {
      try {
        const source = id ? await saved(true) : { type: 'image/webp', data: file.thumbnail };
        if (!button.isConnected) return;
        const image = new Image();
        image.alt = '';
        image.src = imageURL(source);
        await image.decode();
        button.textContent = '';
        button.append(image);
      } catch {
        // Preserve the paperclip fallback for old or unavailable images.
      }
    };
    if (id) visible.observe(button);
    else button.loadThumbnail();
  });
}
