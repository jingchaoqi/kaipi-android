import { uiText } from './components/ui.js';

// Replies share the private JSON channel with unsolicited platform and turn events.
let requestId = 0;
const pendingRequests = new Map();
export let connected = false;

export function disconnect(text) {
  connected = false;
  for (const task of pendingRequests.values()) {
    clearTimeout(task.timer);
    task.reject(new Error(text));
  }
  pendingRequests.clear();
}

export function request(op, body = {}, expected) {
  if (!connected) return Promise.reject(new Error(uiText('本地引擎尚未连接，请稍候或重新连接。')));
  const id = String(++requestId);
  return new Promise((resolve, reject) => {
    const timeout = op.startsWith('catalog.') ? 25000 : 30000;
    const timer = setTimeout(() => {
      pendingRequests.delete(id);
      const error = new Error(uiText('操作等待超时，请重新连接后检查状态。'));
      error.timedOut = true;
      reject(error);
    }, timeout);
    pendingRequests.set(id, { resolve, reject, timer });
    try {
      Native.request(JSON.stringify({ id, op, body, expected }));
    } catch (error) {
      pendingRequests.delete(id);
      clearTimeout(timer);
      reject(error);
    }
  });
}

export function bindBridge(onEvent, back) {
  function receive(json) {
    let message;
    try {
      message = typeof json === 'string' ? JSON.parse(json) : json;
    } catch {
      return;
    }
    if (message.id === 'reconnect') {
      if (message.error) return onEvent('disconnected', message.error);
      connected = true;
      return onEvent('ready', message.result);
    }
    if (message.id) {
      const id = String(message.id);
      const task = pendingRequests.get(id);
      if (!task) return; // Timed out or superseded by a workspace change.
      pendingRequests.delete(id);
      clearTimeout(task.timer);
      if (message.error) task.reject(new Error(message.error));
      else task.resolve(message.result);
      return;
    }
    if (message.event === 'ready') {
      if (message.protocol !== 1) return onEvent('disconnected', uiText('运行时版本不兼容，请更新应用。'));
      connected = true;
    }
    onEvent(message.event, message.event === 'fatal' ? message.error : message.data);
  }
  window.kaipi = { receive, back };
  if (window.Native) Native.ready();
  else onEvent('disconnected', uiText('请在 Android 应用中打开，或连接本地开发预览。'));
}
