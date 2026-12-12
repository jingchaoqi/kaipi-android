/** Measure the rendered UI before Playwright can scroll a clipped control into view. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';
import { emulateWebView83 } from './webview.mjs';

// Include both sides of the full-screen tree and simultaneous side-panel breakpoints.
const viewports = [
  [320, 568], [360, 740], [384, 616], [412, 915], [600, 900],
  [800, 900], [801, 800], [959, 800], [960, 800], [1280, 800],
];

// Runs in the page. All measurements are CSS pixels, independent of device density.
function checkLayout(view) {
  function check(ok, message) {
    if (!ok) throw new Error(`${innerWidth}×${innerHeight} ${view}: ${message}`);
  }
  const element = (selector) => {
    const el = document.querySelector(selector);
    check(el, `missing ${selector}`);
    return el;
  };
  const rect = (selector) => element(selector).getBoundingClientRect();
  const near = (a, b) => Math.abs(a - b) <= 0.5;
  const center = (r) => r.top + r.height / 2;

  function target(selector) {
    const el = element(selector);
    const r = el.getBoundingClientRect();
    check(r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= 0 &&
      r.right <= innerWidth && r.bottom <= innerHeight, `${selector} out of view: ${JSON.stringify(r)}`);
    const x = r.left + r.width / 2, y = center(r);
    for (const [px, py] of [[x, y], [r.left + 4, y], [r.right - 4, y], [x, r.top + 4], [x, r.bottom - 4]]) {
      const hit = document.elementFromPoint(px, py);
      check(el.contains(hit), `${selector} blocked at (${px}, ${py}) by ${hit?.id || hit?.tagName}`);
    }
    return r;
  }

  function row(left, right, minGap) {
    const a = target(left), b = target(right);
    const gap = b.left - a.right;
    check(gap >= minGap, `${left} → ${right} gap ${gap}, expected at least ${minGap}`);
    check(near(center(a), center(b)), `${left} and ${right} vertically misaligned`);
  }

  function composerButton(selector, width, iconSize) {
    const button = rect(selector), icon = rect(selector + ' svg');
    check(button.width === width && button.height === 34,
      `${selector} is ${button.width}×${button.height}, expected ${width}×34`);
    check(icon.width === iconSize && icon.height === iconSize && near(center(button), center(icon)) &&
      near(button.left + button.width / 2, icon.left + icon.width / 2), `${selector} icon resized or off-center`);
    return button;
  }

  check(element('#app').clientHeight === innerHeight, 'app does not fill the viewport');
  check(document.documentElement.scrollWidth <= innerWidth, 'page overflows horizontally');

  if (view === 'dialog') {
    const overlay = rect('#overlay');
    check(overlay.left === 0 && overlay.top === 0 && overlay.right === innerWidth &&
      overlay.bottom === innerHeight, 'modal backdrop does not cover the viewport');
    target('#dialog-close');
    row('#cancel', '#rename-form [type=submit]', 8);
    return;
  }

  if (view === 'tree') {
    target('#tree-close');
    const panel = rect('#context-panel');
    if (innerWidth <= 800) {
      check(panel.left === 0 && panel.right === innerWidth && panel.bottom === innerHeight,
        'tree does not cover the phone viewport');
    } else {
      check(rect('.main').width >= 320 && rect('.main').right <= panel.left, 'tree squeezes or covers chat');
      target('#send');
      target('#tree-toggle');
    }
    const inspector = element('#inspector');
    inspector.scrollTop = inspector.scrollHeight;
    for (const action of ['detail', 'archive', 'rewind']) target(`[data-node-action="${action}"]`);
    row('.node-actions button:first-child', '.node-actions button:nth-child(2)', 6);
    const gap = rect('.node-actions button:nth-child(3)').top - rect('.node-actions button:first-child').bottom;
    check(gap >= 6, `node action rows too close: ${gap}`);
    return;
  }

  row('#sidebar-toggle', '#model-picker', 0);
  row('#model-picker', '#tree-toggle', 0);
  target('#cursor-chip');
  target('#draft');
  row('#attach', '#explore-toggle', 6);
  row('#explore-toggle', '#send', 8);
  composerButton('#attach', 30, 17);
  const button = composerButton('#send', 34, 18);
  const explore = rect('#explore-toggle');
  check(near(explore.top, button.top) && near(explore.bottom, button.bottom),
    `explore height ${explore.height} does not match send/stop height ${button.height}`);
  check(near(button.right, rect('#draft').right), 'send/stop button no longer aligned with the draft');
  if (view === 'keyboard') {
    const jump = target('#jump-bottom');
    check(jump.bottom <= rect('.composer-area').top, 'jump button covers composer');
    check(jump.top >= rect('#scroll').top, 'jump button covers conversation header');
  }
  return { title: rect('#rename').top, x: button.x, y: button.y };
}

async function exercise(page, url, width, height) {
  // Keep the running state deterministic. Actual turn delivery and cancellation are tested in gui.mjs.
  let snapshot;
  await page.route('**/rpc', async (route) => {
    const { id, op } = route.request().postDataJSON();
    if (op === 'turn' || op === 'stop') return route.fulfill({ json: { id, result: {} } });
    if (op !== 'state') return route.continue();
    const response = await route.fetch();
    const message = await response.json();
    snapshot = message.result;
    snapshot.status.model = 'a-very-long-model-name-that-needs-to-truncate-on-a-phone';
    if ([320, 412, 801, 960].includes(width)) snapshot.preferences.language = 'en';
    await route.fulfill({ json: message });
  });
  await page.goto(url);
  await page.waitForSelector('.turn');
  const measure = async (view) => {
    // Touch release can leave the intentional :active press scale in effect for a frame.
    await page.waitForFunction(() => !document.querySelector('button:active'));
    return page.evaluate(checkLayout, view);
  };
  const idle = await measure('idle');
  const explore = page.locator('#explore-toggle');
  if (await explore.getAttribute('aria-pressed') === 'false') await explore.tap();
  await page.hover('#attach');
  assert.equal(await explore.getAttribute('aria-pressed'), 'true');
  assert.deepEqual(await measure('explore'), idle);
  await page.fill('#draft', 'Test');
  assert.deepEqual(await measure('send'), idle);
  await page.tap('#send');
  await page.waitForSelector('#send use[href="#i-stop"]', { state: 'attached' });
  await page.waitForFunction(() => document.getElementById('draft').value === '');
  assert.deepEqual(await measure('stop'), idle);

  if (width <= 412) {
    await page.fill('#draft', 'long draft\n'.repeat(18));
    await page.setViewportSize({ width, height: width === 384 ? 339 : 400 });
    await page.locator('#scroll').evaluate((el) => { el.scrollTop = 0; });
    await page.waitForSelector('#jump-bottom');
    const raised = await measure('keyboard');
    assert.equal(raised.title, idle.title, 'keyboard shifted the title');
    assert.equal(raised.x, idle.x, 'keyboard shifted stop button horizontally');
    await page.setViewportSize({ width, height });
    await page.fill('#draft', 'Test');
  }
  await Promise.all([
    page.waitForRequest((r) => r.url().endsWith('/rpc') && r.postDataJSON().op === 'stop'),
    page.tap('#send'),
  ]);
  await page.evaluate((data) => kaipi.receive({ event: 'settled', data }), snapshot);
  await page.waitForSelector('#send use[href="#i-arrow"]', { state: 'attached' });
  assert.deepEqual(await measure('restored'), idle);

  await page.tap('#rename');
  await measure('dialog');
  await page.tap('#cancel');
  await page.tap('#cursor-chip');
  await measure('tree');
}

const server = spawn(process.env.KAIPI_TEST_PYTHON || 'python3', ['scripts/preview.py', '--seed', '--port', '0'],
  { stdio: ['ignore', 'pipe', 'inherit'] });
let browser;
try {
  const url = await new Promise((resolve, reject) => {
    server.stdout.on('data', (chunk) => {
      const match = String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) resolve(match[0]);
    });
    server.on('error', reject);
    server.on('exit', (code) => reject(new Error('Preview exited: ' + code)));
  });
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN, args: ['--no-sandbox'] });
  for (const legacy of [false, true]) {
    const profile = legacy ? 'webview83-fallbacks' : 'chromium';
    for (const [width, height] of viewports) {
      const page = await browser.newPage({
        viewport: { width, height }, isMobile: true, hasTouch: true, reducedMotion: 'reduce',
      });
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      try {
        if (legacy) await emulateWebView83(page);
        await exercise(page, url, width, height);
        assert.deepEqual(errors, []);
      } catch (error) {
        const path = `app/build/reports/gui-layout/${profile}-${width}x${height}.png`;
        await page.screenshot({ path });
        console.error(`FAIL: ${profile} ${width}×${height}, screenshot: ${path}`);
        throw error;
      } finally {
        await page.close();
      }
    }
    console.log(`PASS: ${profile}, ${viewports.length} viewports, composer, keyboard, dialog and tree geometry.`);
  }
} finally {
  await browser?.close();
  server.kill('SIGTERM');
}
