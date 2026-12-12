import { request } from './bridge.js';
import { toast } from './components/ui.js';

// The last core snapshot is read-only to the views. Local edits and in-flight turns
// have separate lifetimes and must never mutate core's view of the session.
export let state = null;
let onChange;

export function bindStore(render) {
  onChange = render;
}

export function acceptSnapshot(next, source = 'mutation') {
  if (!next?.nodes) return;
  const previous = state;
  state = next;
  onChange(previous, source);
}

export async function mutate(op, body = {}, message = '') {
  const next = await request(op, body);
  acceptSnapshot(next);
  if (message) toast(message);
  return next;
}
