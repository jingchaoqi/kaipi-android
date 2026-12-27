// Marked can revise earlier blocks (links, lists, fences). Reconcile the actual
// rendered markup, retaining text nodes and scroll containers wherever possible.
export function updateStreamContent(parent, html) {
  const template = document.createElement('template');
  template.innerHTML = html;
  syncChildren(parent, template.content);
}

function syncChildren(parent, source) {
  let current = parent.firstChild;
  // This button belongs to the view, not the Markdown document.
  if (parent.localName === 'pre' && current?.classList?.contains('copy-code')) {
    current = current.nextSibling;
  }
  for (const next of Array.from(source.childNodes)) {
    if (!current) {
      parent.append(next);
      continue;
    }
    const sibling = current.nextSibling;
    if (current.localName === 'details' && next.localName === 'details') next.open = current.open;
    if (!current.isEqualNode(next)) {
      if (current.nodeType === Node.TEXT_NODE && next.nodeType === Node.TEXT_NODE) {
        // Setting textContent would collapse a selection in the unchanged prefix.
        const before = current.data;
        const after = next.data;
        if (after.startsWith(before)) current.appendData(after.slice(before.length));
        else {
          let prefix = 0;
          while (prefix < before.length && before[prefix] === after[prefix]) prefix++;
          current.replaceData(prefix, before.length - prefix, after.slice(prefix));
        }
      } else if (current.nodeType === Node.ELEMENT_NODE && current.cloneNode(false).isEqualNode(next.cloneNode(false))) {
        syncChildren(current, next);
      } else {
        current.replaceWith(next);
      }
    }
    current = sibling;
  }
  while (current) {
    const sibling = current.nextSibling;
    current.remove();
    current = sibling;
  }
}
