import { request } from './bridge.js';
import { toast, uiText } from './components/ui.js';

// The last core snapshot is read-only to the views. Local edits and in-flight turns
// have separate lifetimes and must never mutate core's view of the session.
export let state = null;
export let changing = false;
let onChange, onChanging, onDisconnect;

export function bindStore(render, updateControls, disconnect) {
  onChange = render;
  onChanging = updateControls;
  onDisconnect = disconnect;
}

export function acceptSnapshot(next, source = 'mutation') {
  if (!next?.nodes) return;
  const previous = state;
  state = next;
  onChange(previous, source);
}

export async function mutate(op, body = {}, message = '') {
  // Each mutation returns a complete snapshot. Keep the old draft editable until
  // the change is acknowledged, but never submit against an unconfirmed cursor.
  if (changing) throw new Error(uiText('正在切换，请稍候。'));
  changing = true;
  onChanging();
  try {
    const next = await request(op, body);
    acceptSnapshot(next);
    if (message) toast(message);
    return next;
  } catch (error) {
    // Never guess which session is actually active after a lost reply.
    if (error.timedOut) {
      let next;
      try {
        next = await request('state');
      } catch {
        onDisconnect(uiText('无法确认运行状态，请重新连接。'));
        throw error;
      }
      // A confirmed cursor must also commit the user's mode (go vs explore).
      const reached = op === 'go' && next.session === state.session && next.leaf === body.id;
      acceptSnapshot(next);
      if (reached) return next;
    }
    throw error;
  } finally {
    changing = false;
    onChanging();
  }
}
