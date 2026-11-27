// Run against ./service.sh start. Requires Playwright and a local Chrome install.
// PLAYWRIGHT_MODULE can point to an existing Playwright installation.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

const base = process.env.PLAYGROUND_TEST_URL || 'http://127.0.0.1:3000';
const root = path.resolve(__dirname, '../..');
const screenshots = process.env.UPDATE_SCREENSHOTS === '1'
  ? path.join(root, 'docs') : path.join(root, '.run/ui');

async function main() {
  await fs.mkdir(screenshots, { recursive: true });
  const review = path.join(root, '.run/ui');
  await fs.mkdir(review, { recursive: true });
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  const sessions = new Set();
  const requests = context.request;
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', async response => {
    if (response.url() === `${base}/sessions` && response.request().method() === 'POST' && response.ok()) {
      const data = await response.json();
      sessions.add(data.session_id);
    }
  });
  // No browser test should call a configured external model.
  await page.route('**/playground/chat', route => route.abort());
  await page.route('**/sessions/*/compact', route => route.abort());

  async function api(url, data) {
    const response = data === undefined
      ? await requests.get(`${base}${url}`)
      : await requests.post(`${base}${url}`, { data });
    assert(response.ok(), `${url}: ${await response.text()}`);
    return response.json();
  }

  async function toolSession() {
    const created = await api('/sessions', { auto_compress: false });
    sessions.add(created.session_id);
    const messages = `/sessions/${created.session_id}/messages`;
    const first = await api(messages, {
      role: 'user', content: '帮我查一下天气', expected_version: created.context_version,
    });
    await api(messages, {
      role: 'assistant', content: '', expected_version: first.context_version,
      tool_calls: [{ id: 'weather-1', type: 'function', function: { name: 'weather', arguments: '{"city":"上海"}' } }],
    });
    return created.session_id;
  }

  async function waitIdle(counts) {
    await page.waitForFunction(expected =>
      document.querySelector('#counts').textContent === expected && !document.querySelector('#run').disabled,
    counts);
  }

  try {
    await page.goto(`${base}/diff`);
    assert.equal(await page.locator('.app-navbar').count(), 1);
    assert.equal(await page.locator('.notice, .intro, #description').count(), 0);
    assert.equal(await page.locator('.nav-tabs').count(), 1);
    const diffStyles = await page.locator('link[rel="stylesheet"]').evaluateAll(links => links.map(link => link.href));
    await page.getByText('服务正常', { exact: true }).waitFor();
    await page.screenshot({ path: path.join(review, 'diff-empty.png'), fullPage: true });
    await page.locator('#step').click();
    await waitIdle('1 / 1');
    await page.locator('#step').click();
    await waitIdle('2 / 3');
    await page.getByRole('button', { name: '请求 3', exact: true }).click();
    await page.getByRole('tab', { name: '对话与工具' }).click();
    await page.locator('.tool-card').filter({ hasText: '工具结果' }).waitFor();
    await page.locator('#run').click();
    await waitIdle('5 / 6');
    await page.getByRole('tab', { name: '变化对照' }).click();
    assert.match(await page.locator('#view').innerText(), /提交答案前/);
    assert.match(await page.locator('#view').innerText(), /提交答案后/);
    await page.locator('#verify').click();
    await page.waitForFunction(() => document.querySelector('#status').textContent.startsWith('校验通过'));
    await page.screenshot({ path: path.join(screenshots, 'context-diff.png'), fullPage: true });

    const downloaded = page.waitForEvent('download');
    await page.locator('#export').click();
    const download = await downloaded;
    const records = (await fs.readFile(await download.path(), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(records.length, 5);
    assert.equal(records[0].calls[0].kind, 'snapshot');
    assert.equal(records[1].calls.length, 2);
    assert(records.slice(1).every(turn => turn.calls.every(call => call.kind === 'patch')));

    await page.locator('#tab-changes').focus();
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.locator('#tab-patch').getAttribute('aria-selected'), 'true');
    await page.getByRole('tab', { name: '完整输入', exact: true }).click();
    assert.equal(JSON.parse(await page.locator('#view pre').innerText()).inputs.variables['模式'], '核对');
    await page.locator('.editor summary').click();
    await page.locator('#prepare').click();
    const calls = JSON.parse(await page.locator('#editor').inputValue());
    calls[0].context.prompt[2].content += ' 只用一句话回答。';
    await page.locator('#editor').fill(JSON.stringify(calls, null, 2));
    await page.locator('#append').click();
    await waitIdle('6 / 7');
    await page.locator('#editor').fill('not json');
    await page.locator('#append').click();
    await page.waitForFunction(() => document.querySelector('#status').classList.contains('error'));
    assert.equal(await page.locator('#counts').innerText(), '6 / 7');

    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('#tab-changes').click();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'diff mobile overflow');
    await page.screenshot({ path: path.join(review, 'diff-mobile.png'), fullPage: true });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(base);
    assert.equal(await page.locator('.app-navbar').count(), 1);
    assert.deepEqual(await page.locator('link[rel="stylesheet"]').evaluateAll(links => links.map(link => link.href)), diffStyles);
    await page.screenshot({ path: path.join(review, 'chat-empty.png'), fullPage: true });
    await page.locator('#fixtureButton').click();
    await page.waitForFunction(() => document.querySelector('#metricTurns').textContent === '5' && !document.querySelector('#fixtureButton').disabled);
    assert.equal(await page.locator('.turn-context').count(), 5);
    assert.equal(await page.locator('#compressButton').isEnabled(), true);
    await page.locator('.turn-context summary').first().click();
    await page.locator('#toast.visible').waitFor({ state: 'hidden' });
    await page.screenshot({ path: path.join(screenshots, 'playground.png'), fullPage: true });
    await page.locator('#themeButton').click();
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
    await page.goto(`${base}/diff`);
    assert.equal(await page.locator('html').getAttribute('data-bs-theme'), 'dark');
    await page.goto(base);
    assert.equal(await page.locator('html').getAttribute('data-bs-theme'), 'dark');
    await page.locator('#languageButton').click();
    assert.equal(await page.locator('html').getAttribute('lang'), 'en');
    await page.locator('#themeButton').click();
    await page.locator('#languageButton').click();
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `chat overflow at ${width}`);
      if (width === 390) await page.screenshot({ path: path.join(review, 'chat-mobile.png'), fullPage: true });
    }
    await page.setViewportSize({ width: 1440, height: 1000 });

    const first = await toolSession();
    const second = await toolSession();
    await page.locator('#refreshButton').click();
    await page.locator(`#sessionSelect option[value="${first}"]`).waitFor({ state: 'attached' });
    await page.locator('#sessionSelect').selectOption(first);
    const input = page.locator('[data-tool-result="weather-1"]');
    await input.fill('{"weather":"晴","temperature":23}');
    await input.focus();
    await input.evaluate(element => element.setSelectionRange(5, 5));
    let pollCount = 0;
    const countPolls = response => {
      if (response.url() === `${base}/sessions/${first}/context`) pollCount++;
    };
    page.on('response', countPolls);
    await page.waitForResponse(response => response.url() === `${base}/sessions/${first}/context`);
    await page.waitForResponse(response => response.url() === `${base}/sessions/${first}/context`);
    await page.waitForFunction(() => document.querySelector('[data-tool-result]') === document.activeElement);
    assert(pollCount >= 2);
    assert.equal(await input.inputValue(), '{"weather":"晴","temperature":23}');
    assert.equal(await input.evaluate(element => element.selectionStart), 5);
    page.off('response', countPolls);
    await page.locator('#languageButton').click();
    assert.equal(await input.inputValue(), '{"weather":"晴","temperature":23}');
    assert.equal(await page.getByLabel('Tool result').count(), 1);
    await page.locator('#sessionSelect').selectOption(second);
    await page.waitForFunction(() => document.querySelector('[data-tool-result]')?.value.includes('received'));
    assert.notEqual(await input.inputValue(), '{"weather":"晴","temperature":23}');
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({
      diff: 'five turns / six requests, replay, export, custom input, invalid input, keyboard tabs',
      chat: 'five-turn fixture, language and theme switch',
      toolInput: 'survives polling with caret and focus; isolated between sessions',
      layout: 'desktop and mobile, no horizontal overflow',
      modelCalls: 0,
      pageErrors: errors,
    }, null, 2));
  } finally {
    await page.close();
    for (const id of sessions) await requests.delete(`${base}/sessions/${id}`);
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
