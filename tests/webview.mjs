/** Exercise the WebView 83 fallbacks in Chromium. Install before navigation. */
export async function emulateWebView83(page) {
  await page.addInitScript(() => { delete Array.prototype.at; });
  await page.route('**/*.css', async (route) => {
    const response = await route.fetch();
    // Discard unsupported declarations before the cascade, preserving vh fallbacks.
    let css = (await response.text()).replace(/([{;]\s*)(?:inset\s*:[^;}]*|[\w-]+\s*:[^;}]*\d+dvh[^;}]*)/gi, '$1');
    // Old button defaults and missing flex gaps. Leave CSS Grid gaps intact.
    if (route.request().url().endsWith('/style.css')) {
      css = `
        button { align-items: flex-start }
        .topbar, .top-left, .assistant-meta, .context-bar, .cursor-chip, .attachments,
        .composer-tools, .composer-tools *, .tree-node, .inspector-stats, .secondary-actions, .dialog-footer {
          gap: 0 !important;
        }
      ` + css;
    }
    await route.fulfill({ response, body: css });
  });
}
