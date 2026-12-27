/** Exercise the boundaries between native delivery, editing a draft and rendering a turn. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';
import { checkDestinations, checkStreaming, checkModelSelection } from './conversation-checks.mjs';

const server = spawn(
  process.env.KAIPI_TEST_PYTHON || 'python3',
  ['scripts/preview.py', '--seed', '--port', '0'],
  { stdio: ['ignore', 'pipe', 'inherit'] }
);
let browser;
try {
  const url = await new Promise((resolve, reject) => {
    server.stdout.on('data', (chunk) => {
      const match = String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) resolve(match[0]);
    });
    server.on('exit', reject);
  });
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_BIN || undefined,
    args: ['--no-sandbox'],
  });
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const errors = [];
  const requests = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (req) => {
    if (req.url().endsWith('/rpc')) requests.push(req.postDataJSON().op);
  });
  const ready = () => page.waitForFunction(() => document.getElementById('connection').hidden);
  await page.goto(url);
  await ready();

  // Hold delivery, not execution. Both the handshake and the ACK can arrive after the user types.
  async function hold(op) {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const handler = async (route) => {
      const response = await route.fetch();
      if (route.request().postDataJSON().op === op) await gate;
      await route.fulfill({ response });
    };
    await page.route('**/rpc', handler);
    return async () => {
      release();
      await page.unrouteAll({ behavior: 'wait' });
    };
  }

  const resume = await hold('state');
  await page.reload();
  await page.fill('#draft', '引擎启动时输入');
  assert.ok(await page.isVisible('#connection'));
  assert.ok(await page.isDisabled('#send'));
  await resume();
  await ready();
  assert.equal(await page.inputValue('#draft'), '引擎启动时输入');
  await page.reload();
  await ready();
  assert.equal(await page.inputValue('#draft'), '引擎启动时输入');

  await page.setInputFiles('#file-input', {
    name: 'first.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('one'),
  });
  await page.waitForSelector('.attachment-chip');
  const acknowledge = await hold('turn');
  await page.click('#send');
  await page.fill('#draft', '下一条草稿');
  await acknowledge();
  await page.waitForFunction(() => !document.querySelector('#live-turn'));
  assert.equal(await page.inputValue('#draft'), '下一条草稿');
  assert.equal(await page.locator('.attachment-chip').count(), 0);
  assert.equal(requests.filter((op) => op === 'turn').length, 1);

  // A rejected turn should unlock the composer and keep its input for correction.
  await page.route('**/rpc', async (route) => {
    const { op, id } = route.request().postDataJSON();
    if (op !== 'turn') return route.continue();
    await route.fulfill({ json: { id, error: 'Rejected by fixture' } });
  });
  await page.click('#send');
  await page.waitForFunction(() => document.getElementById('toast').textContent === 'Rejected by fixture');
  assert.equal(await page.inputValue('#draft'), '下一条草稿');
  assert.equal(await page.getAttribute('#send', 'aria-label'), '发送消息');
  assert.ok(await page.isEnabled('#send'));
  await page.unrouteAll({ behavior: 'wait' });

  // A very fast turn can settle before the acknowledgement. The delayed reply
  // must not erase a subsequent edit, even when the user retypes the same words.
  const late = await hold('turn');
  await page.click('#send');
  await page.waitForSelector('#live-turn');
  await page.waitForFunction(() => !document.querySelector('#live-turn'));
  assert.equal(await page.inputValue('#draft'), '');
  await page.fill('#draft', '下一条草稿');
  await late();
  assert.equal(await page.inputValue('#draft'), '下一条草稿');
  assert.equal(requests.filter((op) => op === 'turn').length, 3);

  await page.waitForSelector('#toast', { state: 'hidden' });
  await page.setViewportSize({ width: 384, height: 616 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.click('#tree-toggle');
  await page.click('.tree-node.current');
  // Playwright can scroll overflow:hidden ancestors automatically. A finger cannot.
  // Scroll only the inspector, and verify that the actions are really reachable.
  assert.equal(await page.locator('#inspector .secondary-actions button').count(), 2);
  const reachable = await page.evaluate(() => {
    const inspector = document.getElementById('inspector');
    inspector.scrollTop = inspector.scrollHeight;
    return ['detail', 'archive'].every((action) => {
      const button = inspector.querySelector('[data-node-action="' + action + '"]');
      const rect = button.getBoundingClientRect();
      const target = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return rect.bottom <= innerHeight && button.contains(target);
    });
  });
  assert.ok(reachable, 'The bottom row of node actions is clipped.');
  await page.click('[data-node-action=detail]');
  await page.waitForSelector('#dialog-close');
  assert.equal(requests.filter((op) => op === 'node').length, 1);
  await page.click('#dialog-close');

  // A delayed read must not present a sheet after leaving the node.
  const releaseNode = await hold('node');
  await page.click('[data-node-action=detail]');
  await page.click('#tree-close');
  await releaseNode();
  await page.click('#cursor-chip');
  assert.ok(await page.isHidden('#overlay'));
  const root = await page.locator('.turn').first().getAttribute('data-turn');
  await page.click(`[data-collapse="${root}"]`);
  assert.ok(await page.isHidden('#inspector'));
  assert.equal(await page.locator('.tree-node.current').count(), 0);
  await page.click('#tree-close');
  await page.click('#cursor-chip');
  assert.equal(await page.locator('.tree-node.current.selected').count(), 1);
  await page.click('#tree-close');

  // Keep the active sheet when a previously submitted form finally completes.
  const releaseName = await hold('rename');
  await page.click('#rename');
  await page.fill('#rename-input', '重命名测试');
  await page.click('#rename-form [type=submit]');
  await page.click('#dialog-close');
  await page.click('#model-picker');
  await page.click('#manage-models');
  await page.fill('#provider-key', 'discard-on-close');
  await releaseName();
  await page.waitForFunction(() => document.getElementById('chat-title').textContent === '重命名测试');
  assert.equal(await page.inputValue('#provider-key'), 'discard-on-close');
  assert.equal(requests.filter((op) => op === 'configuration').length, 1);
  await page.click('#dialog-close');
  assert.equal(await page.locator('#provider-key').count(), 0);

  // Android returns from the picker before the document provider has read the file.
  // Hold validation too, without focusing the textarea or opening the keyboard.
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAFUlEQVR4nGM0S/RiYGBgYGBgYoABAA/6AOUTlqL+AAAAAElFTkSuQmCC';
  await page.setViewportSize({ width: 390, height: 844 });
  await page.fill('#draft', '这张图片里有什么？');
  await page.evaluate(() => {
    Native.pickFile = (id) => {
      window.pickId = id;
      kaipi.receive({ event: 'filesLoading', data: { id, value: 1 } });
    };
  });
  await page.click('#attach');
  assert.ok(await page.isVisible('.attachment-chip.preparing'));
  assert.ok(await page.isDisabled('#send'));
  await page.evaluate(() => kaipi.receive({ event: 'fileError', data: { id: window.pickId, value: '附件读取失败' } }));
  assert.equal(await page.locator('.attachment-chip').count(), 0);
  assert.equal(await page.inputValue('#draft'), '这张图片里有什么？');
  assert.ok(await page.isEnabled('#send'));
  const validated = await hold('attachments');
  await page.click('#attach');
  await page.evaluate((data) => kaipi.receive({
    event: 'files', data: { id: window.pickId, value: [{ name: '照片.png', data }] },
  }), png);
  assert.equal(await page.textContent('.attachment-chip.preparing'), '照片.png');
  assert.ok(await page.isDisabled('#send'));
  assert.ok(await page.isDisabled('#attach'));
  await validated();
  await page.waitForSelector('.attachment-chip img');
  assert.ok(await page.isEnabled('#send'));
  assert.ok(await page.evaluate(() => document.activeElement !== document.getElementById('draft')));
  await page.click('#send');
  await page.waitForSelector('#live-turn .sent-image img');
  await page.waitForFunction(() => document.querySelector('#live-turn .markdown')?.innerText.includes('可以。先把问题'));
  await page.waitForFunction(() => !document.querySelector('#live-turn'));
  assert.equal(await page.locator('.turn').last().locator('.markdown').count(), 1);
  const checkImage = async () => {
    await page.waitForSelector('.sent-image img');
    const question = page.locator('.turn-question').last();
    assert.equal(await question.locator('.question-bubble').textContent(), '这张图片里有什么？');
    const tile = question.locator('.sent-image');
    await tile.click();
    await page.waitForSelector('.image-preview img');
    assert.equal(await page.getAttribute('.image-preview img', 'src'), 'data:image/png;base64,' + png);
    await page.evaluate(() => kaipi.back());
    assert.ok(await page.isHidden('#overlay'));
  };
  await checkImage();
  await page.reload();
  await ready();
  await checkImage();
  assert.ok(!(await page.evaluate(() => localStorage.getItem('kaipi.drafts'))).includes(png));

  // Long drafts and eight attachments with the IME raised on a small phone.
  await page.fill('#draft', '多行文字\n'.repeat(20));
  await page.setInputFiles(
    '#file-input',
    Array.from({ length: 8 }, (_, i) => ({
      name: `long-attachment-name-${i}.txt`,
      mimeType: 'text/plain',
      buffer: Buffer.from('test'),
    }))
  );
  await page.waitForFunction(() => document.querySelectorAll('.attachment-chip').length === 8);
  await page.setViewportSize({ width: 360, height: 400 });
  await page.locator('#scroll').evaluate((el) => {
    el.scrollTop = 0;
  });
  await page.waitForSelector('#jump-bottom');
  const hit = (selector) =>
    page.locator(selector).evaluate((el) => {
      const r = el.getBoundingClientRect();
      return (
        r.top >= 0 &&
        r.bottom <= innerHeight &&
        el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
      );
    });
  assert.ok(await hit('#send'));
  assert.ok(await hit('#draft'));
  const jump = await page.locator('#jump-bottom').boundingBox();
  assert.ok(jump.y + jump.height <= (await page.locator('.composer-area').boundingBox()).y);
  await page.click('#sidebar-toggle');
  await page.locator('#sidebar').evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  assert.ok(await hit('#settings'));
  await page.click('#sidebar-close');
  await page.setViewportSize({ width: 820, height: 880 });
  await page.click('#sidebar-toggle');
  await page.click('#tree-toggle');
  assert.ok((await page.locator('.main').boundingBox()).width >= 320);
  assert.ok(await hit('#send'));
  await page.click('#tree-close');

  // Deliver repeated tool calls and phase changes independently of model timing.
  // The same command can run twice. Only the one the reader opened stays open.
  await page.evaluate(() => {
    window.sendEvent = (kind, text) => kaipi.receive({ event: 'turn', data: { kind, text } });
    window.originalRow = document.querySelector('.turn');
    const parse = marked.parse;
    window.parses = 0;
    window.marked = {
      ...marked,
      parse(...args) {
        window.parses++;
        return parse(...args);
      },
    };
    sendEvent('start', '检查渲染');
    sendEvent('text', '~~~js\nlet x = 1;\n~~~');
    sendEvent('cmd', 'example');
    sendEvent('out', 'first output');
    sendEvent('cmd', 'example');
  });
  await page.waitForSelector('#live-turn .copy-code');
  await page.locator('#live-turn .tool summary').last().click();
  await page.evaluate(() => {
    sendEvent('out', '');
    sendEvent('phase', '样例阶段');
  });
  await page.waitForFunction(() => document.querySelector('.live-phase').textContent.includes('样例阶段'));
  assert.equal(await page.evaluate(() => window.parses), 1);
  assert.ok(await page.evaluate(() => window.originalRow === document.querySelector('.turn')));
  assert.deepEqual(
    await page.locator('#live-turn .tool').evaluateAll((items) => items.map((el) => el.open)),
    [false, true]
  );
  assert.equal(await page.locator('#live-turn .tool pre').last().textContent(), '无输出');
  // Preview deltas across frames, then reconcile the authoritative blocks once.
  await page.evaluate(() => {
    sendEvent('phase', '压缩历史');
    sendEvent('compacted', 'S1');
  });
  await page.waitForFunction(() => document.querySelector('.live-phase').textContent.includes('压缩历史'));
  assert.match(await page.textContent('#toast'), /已压缩历史上下文/);
  await page.evaluate(() => sendEvent('text_delta', '第一'));
  await page.waitForFunction(() => document.querySelector('.live-content').textContent.includes('第一'));
  await page.evaluate(() => sendEvent('text_delta', '段**回答**'));
  await page.waitForSelector('.live-content strong');
  assert.equal(await page.innerText('.live-content strong'), '回答');
  await page.evaluate(() => {
    sendEvent('text', '第一段**回答**');
    sendEvent('cmd', 'last command');
    sendEvent('out', 'last output');
    sendEvent('text_delta', '待校正');
  });
  await page.waitForFunction(() => document.querySelector('.live-content').textContent.includes('待校正'));
  await page.evaluate(() => {
    sendEvent('text', '校正后');
    sendEvent('text', '另一个文本块');
  });
  await page.waitForFunction(() => document.querySelector('.live-content').textContent.includes('校正后'));
  assert.deepEqual((await page.locator('.live-content .markdown').allInnerTexts()).slice(1),
    ['第一段回答', '校正后', '另一个文本块']);
  assert.deepEqual(await page.locator('.live-content .tool').evaluateAll((items) => items.map((el) => el.open)),
    [false, true, false]);
  assert.ok(await page.evaluate(() => window.originalRow === document.querySelector('.turn')));
  await page.setViewportSize({ width: 1080, height: 810 });
  await page.reload();
  await ready();
  await checkDestinations(page, hold);
  await checkStreaming(page);
  await page.reload();
  await ready();
  await checkModelSelection(page);
  assert.deepEqual(errors, []);
  console.log(
    'PASS: drafts, attachments, session and branch changes, response ordering, dialogs, keyboard, streaming and model selection.'
  );
} finally {
  await browser?.close();
  server.kill('SIGTERM');
}
