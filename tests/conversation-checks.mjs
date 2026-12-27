import assert from 'node:assert/strict';

const cursor = (page) => page.evaluate(async () => {
  const { state } = await import('./store.js');
  const { session, leaf, trunk, active, latest_attempt } = state;
  return { session, leaf, trunk, active, latest: latest_attempt?.id ?? null };
});

async function send(page) {
  const { trunk, ...expected } = await cursor(page);
  const request = page.waitForRequest((r) => r.url().endsWith('/rpc') && r.postDataJSON().op === 'turn');
  await page.click('#send');
  const payload = (await request).postDataJSON();
  assert.deepEqual(payload.expected, expected);
  await page.waitForSelector('#live-turn', { state: 'detached' });
  assert.notEqual((await cursor(page)).latest, expected.latest);
  return payload.body;
}

async function blocked(page) {
  assert.ok(await page.isDisabled('#send'));
  assert.ok(await page.isEditable('#draft'));
  assert.ok(await page.isDisabled('[data-retry-turn]'));
  await page.dispatchEvent('#composer', 'submit');
  assert.equal(await page.locator('#live-turn').count(), 0);
}

async function switchChat(page, hold, op, button) {
  const before = await cursor(page);
  const release = await hold(op);
  if (await page.getAttribute('#sidebar-toggle', 'aria-expanded') !== 'true') await page.click('#sidebar-toggle');
  await page.click(button);
  await blocked(page);
  await release();
  await page.waitForSelector('#sidebar-toggle[aria-expanded=false]');
  assert.notEqual((await cursor(page)).session, before.session);
}

export async function checkDestinations(page, hold) {
  const start = await cursor(page);
  await page.fill('#draft', '从这里探索');
  const release = await hold('go');
  await page.locator('[data-branch]').last().click();
  await blocked(page);
  await release();
  await page.waitForSelector('#explore-toggle[aria-pressed=true]');
  assert.equal((await send(page)).explore, true);
  const branch = await cursor(page);
  assert.equal(branch.trunk, start.trunk);
  assert.notEqual(branch.leaf, branch.trunk);

  // A failed change must not discard the draft or alter the selected mode.
  await page.fill('#draft', '草稿 A');
  await page.route('**/rpc', (route) => {
    const { id, op } = route.request().postDataJSON();
    return op === 'go' ? route.fulfill({ json: { id, error: 'Rejected go' } }) : route.continue();
  });
  await page.locator('[data-branch]').first().click();
  await page.waitForFunction(() => document.querySelector('#toast').textContent === 'Rejected go');
  await page.unrouteAll({ behavior: 'wait' });
  assert.deepEqual(await cursor(page), branch);
  assert.equal(await page.inputValue('#draft'), '草稿 A');
  assert.ok(await page.isEnabled('#send'));

  // Native may still be reading A while the user picks B in a different chat.
  await page.evaluate(() => {
    Native.pickFile = (id) => {
      window.pickId = id;
      kaipi.receive({ event: 'filesLoading', data: { id, value: 1 } });
    };
  });
  const pick = async () => {
    await page.click('#attach');
    return page.evaluate(() => window.pickId);
  };
  const deliver = (id, event, value) =>
    page.evaluate((data) => kaipi.receive(data), { event, data: { id, value } });
  const first = await pick();
  await switchChat(page, hold, 'new', '#new-chat');
  assert.ok(await page.isDisabled('#explore-toggle'));
  assert.equal(await page.inputValue('#draft'), '');
  await page.fill('#draft', '草稿 B');
  const second = await pick();
  assert.notEqual(first, second);
  await deliver(first, 'files', [{ name: 'A.txt', data: 'QQ==' }]);
  await deliver(first, 'fileError', 'old picker error');
  await deliver(first, 'filesLoading', 3);
  await deliver(first, 'files', []);
  assert.equal(await page.locator('.attachment-chip.preparing').count(), 1);
  assert.ok(await page.isDisabled('#send'));
  assert.notEqual(await page.textContent('#toast'), 'old picker error');
  const files = [{ name: 'B.txt', data: 'Qg==' }];
  await deliver(second, 'files', files);
  await page.waitForSelector('.attachment-chip:not(.preparing)');
  const sent = await send(page);
  assert.equal(sent.text, '草稿 B');
  assert.deepEqual(sent.attachments, files);
  assert.equal(sent.explore, false);
  const root = await cursor(page);
  assert.ok(root.trunk && root.trunk === root.leaf);
  assert.match(await page.textContent('#cursor-chip'), /N1 · 主干/);

  await page.fill('#draft', '留在 B');
  await deliver(await pick(), 'files', []);
  assert.ok(await page.isEnabled('#send'));
  await switchChat(page, hold, 'resume', '[data-session="' + start.session + '"]');
  assert.equal(await page.inputValue('#draft'), '草稿 A');
  await deliver(first, 'files', [{ name: 'A.txt', data: 'QQ==' }]);
  assert.equal(await page.locator('.attachment-chip').count(), 0);
  // Core may reopen the trunk when resuming. It owns cursor restoration.
  assert.equal((await cursor(page)).latest, branch.latest);
  await page.click('#sidebar-toggle');
  await page.click('[data-session="' + root.session + '"]');
  await page.waitForSelector('#sidebar-toggle[aria-expanded=false]');
  assert.equal(await page.inputValue('#draft'), '留在 B');
  assert.deepEqual(await cursor(page), root);

  // Drop one go acknowledgement after Core has applied it. Trigger only that
  // request's timeout and let the UI query the actual cursor before unlocking.
  await page.evaluate(() => {
    const schedule = window.setTimeout;
    window.setTimeout = (callback, delay, ...args) => {
      if (delay !== 30000) return schedule(callback, delay, ...args);
      window.setTimeout = schedule;
      window.expireGo = callback;
      return 0;
    };
  });
  await page.route('**/rpc', async (route) => {
    if (route.request().postDataJSON().op !== 'go') return route.continue();
    const response = await route.fetch();
    await page.evaluate(() => window.expireGo());
    await route.fulfill({ response });
  });
  const reads = [];
  const record = (r) => { if (r.url().endsWith('/rpc')) reads.push(r.postDataJSON().op); };
  page.on('request', record);
  await page.locator('[data-branch]').last().click();
  await page.waitForSelector('#explore-toggle[aria-pressed=true]');
  page.off('request', record);
  await page.unrouteAll({ behavior: 'wait' });
  assert.deepEqual(reads, ['go', 'state']);
  assert.equal(await page.inputValue('#draft'), '留在 B');
  assert.ok(await page.isEnabled('#send'));
}

export async function checkStreaming(page) {
  const result = await page.evaluate(async () => {
    const { state } = await import('./store.js');
    const fire = (kind, text, node_id) => kaipi.receive({ event: 'turn', data: { kind, text, node_id } });
    const frame = () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    fire('start', '流式测试');
    const prefix = '需要复制的内容。\n\n~~~js\nconst k = "' + '0123456789'.repeat(26) + '";\n';
    fire('text_delta', prefix);
    await frame();
    const block = document.querySelector('#live-turn .markdown p');
    const pre = document.querySelector('#live-turn pre');
    pre.scrollLeft = 120;
    getSelection().setBaseAndExtent(block.firstChild, 0, block.firstChild, 4);
    const inspect = () => [getSelection().toString(), pre.scrollLeft, pre.isConnected, pre.querySelectorAll('.copy-code').length];
    const checks = [inspect()];
    fire('text_delta', 'more\n~~~\n\n未完成');
    await frame();
    checks.push(inspect());
    const text = prefix + 'more\n~~~\n\n已校正';
    fire('text', text);
    await frame();
    checks.push(inspect());
    const turn = { ...state.history.at(-1), id: 'fixture', label: 'N99', parent_id: state.leaf,
      files: [], input: '流式测试', content: [{ kind: 'text', text }] };
    fire('completed', '', turn.id);
    kaipi.receive({ event: 'settled', data: { ...state, latest_attempt: turn, history: [...state.history, turn] } });
    await frame();
    checks.push(inspect());
    return checks;
  });
  for (const check of result) assert.deepEqual(check, ['需要复制', 120, true, 1]);
  assert.match(await page.textContent('[data-turn=fixture] .markdown'), /已校正/);
}

export async function checkModelSelection(page) {
  await page.fill('#draft', '保留输入');
  await page.click('#model-picker');
  await page.click('#manage-models');
  let saves = 0;
  page.on('request', (request) => {
    if (request.url().endsWith('/rpc') && request.postDataJSON().op === 'provider.save') saves++;
  });
  const blockedPaste = await page.locator('#provider-key').evaluate((input) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', 'invalid-\nsecret');
    const paste = new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true });
    return !input.dispatchEvent(paste);
  });
  assert.ok(blockedPaste);
  assert.match(await page.textContent('#provider-error'), /API key/);
  await page.click('#provider-save');
  assert.ok(await page.isVisible('#provider-form'));
  for (const key of ['"invalid-secret"', "'invalid-secret'", 'bad\\key', ' secret', 'secret ', '  ', 'a b', 'a\u200bb']) {
    await page.fill('#provider-key', key);
    await page.click('#provider-save');
    assert.equal(await page.getAttribute('#provider-key', 'aria-invalid'), 'true');
    assert.doesNotMatch(await page.textContent('#provider-error'), /secret/);
  }
  assert.equal(saves, 0);
  await page.fill('#provider-key', '');
  assert.equal(await page.textContent('#provider-error'), '');
  await page.fill('#provider-models', 'replacement');
  await page.click('#provider-save');
  await page.waitForSelector('#overlay', { state: 'hidden' });
  assert.equal(saves, 1);
  assert.equal(await page.textContent('#model-picker span'), '选择模型');
  // Neither path should issue a model request before the user picks a replacement.
  const attempted = [];
  await page.route('**/rpc', (route) => {
    const { id, op } = route.request().postDataJSON();
    if (!['turn', 'retry'].includes(op)) return route.continue();
    attempted.push(op);
    return route.fulfill({ json: { id, error: 'Unexpected submission' } });
  });
  await page.click('[data-retry-turn]');
  await page.waitForSelector('.model-option');
  await page.click('#dialog-close');
  await page.click('#send');
  await page.click('.model-option');
  await page.waitForSelector('#overlay', { state: 'hidden' });
  assert.deepEqual(attempted, []);
  assert.equal(await page.textContent('#model-picker span'), 'replacement');
  assert.equal(await page.inputValue('#draft'), '保留输入');
}
