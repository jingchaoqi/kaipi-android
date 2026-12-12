/* Markdown only: raw HTML is displayed as text, never promoted into app controls. */
(() => {
  // Marked reads the last token with Array.at(). Android WebView < 92
  // lacks it. Keep this compatibility code in the app's own document.
  if (typeof Array.prototype.at !== 'function') {
    Object.defineProperty(Array.prototype, 'at', {
      configurable: true,
      writable: true,
      value(index) {
        const offset = Math.trunc(index) || 0;
        const position = offset < 0 ? this.length + offset : offset;
        return position >= 0 && position < this.length ? this[position] : undefined;
      },
    });
  }

  const escape = (text) =>
    String(text || '').replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
    );
  const renderer = {
    html(token) {
      return escape(token.text);
    },
    image(token) {
      return `<span>[图片：${escape(token.text)}]</span>`;
    },
    link(token) {
      const label = this.parser.parseInline(token.tokens);
      // Local documents open through the Android file surface, never in the app WebView.
      const local =
        token.href &&
        !token.href.startsWith('#') &&
        (!/^[a-z][a-z\d+.-]*:/i.test(token.href) || /^file:/i.test(token.href)) &&
        !token.href.startsWith('//');
      if (local) return `<a href="#" data-workspace-file="${escape(token.href)}">${label}</a>`;
      if (!/^(https?:\/\/|mailto:|#)/i.test(token.href)) return label;
      return `<a href="${escape(token.href)}"${token.title ? ` title="${escape(token.title)}"` : ''}>${label}</a>`;
    },
  };
  marked.use({ renderer });
  function markdown(text) {
    const source = String(text || '');
    try {
      return marked.parse(source, { breaks: true, gfm: true });
    } catch {
      // A single malformed block must not hide the rest of the conversation.
      return `<p>${escape(source).replace(/\n/g, '<br>')}</p>`;
    }
  }
  window.KaipiRender = { markdown };
})();
