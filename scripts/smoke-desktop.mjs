import { _electron } from 'playwright';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

if (!process.env.DISPLAY && process.platform === 'linux') throw new Error('Set DISPLAY to an X11 desktop, or run with xvfb-run -a npm run test:desktop.');
const data = await mkdtemp(join(tmpdir(), 'pasteboard-desktop-'));
const requests = [];
const replies = new Map([
  ['What is 3 + 4?', '**3 + 4 = 7.**'],
  ['Which settings apply to this reply?', 'Stale reply under the previous prompt.'],
  ['What is the old answer?', 'This response was superseded.'],
  ['What is the current answer?', 'This response is current.'],
  ['Good morning. See you tomorrow!', 'おはようございます。また明日！'],
  ['What is the capital of Japan?', 'Tokyo.'],
]);
const heldReplies = new Map();
function holdReply(text) {
  let release;
  heldReplies.set(text, new Promise(resolve => { release = resolve; }));
  return () => { heldReplies.delete(text); release(); };
}
const server = createServer(async (req, res) => {
  let raw = ''; for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  requests.push({ url: req.url, method: req.method, auth: req.headers.authorization, body });
  const text = body.messages[1].content;
  await heldReplies.get(text);
  const status = text === 'A request with no quota.' ? 429 : 200;
  const content = replies.get(text) || '你好，创作的世界。';
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(status === 200 ? { choices: [{ message: { content }, finish_reason: 'stop' }] } : { error: 'Example provider body' }));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const endpoint = `http://127.0.0.1:${server.address().port}/v1`;
let desktop;
const output = [];
async function launch() {
  const instance = await _electron.launch({
    args: [resolve(process.env.PASTEBOARD_SMOKE_APP || '.'), '--no-sandbox', '--disable-dev-shm-usage'],
    env: { ...process.env, PASTEBOARD_USER_DATA: data, PASTEBOARD_DISABLE_GPU: '1',
      NO_PROXY: `${process.env.NO_PROXY || ''},localhost,127.0.0.1`, no_proxy: `${process.env.no_proxy || ''},localhost,127.0.0.1` },
    timeout: 30_000,
  });
  instance.process().stderr?.on('data', chunk => output.push(chunk.toString()));
  const page = await instance.firstWindow();
  await page.waitForFunction(() => window.pasteboard?.isDesktop === true);
  await page.getByRole('heading', { name: '剪贴板', exact: true }).waitFor();
  assert.equal(await page.getByTestId('compact-board').evaluate(board => getComputedStyle(board).backgroundColor), 'rgb(242, 243, 245)');
  const bounds = await instance.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds());
  assert.equal(bounds.width, 400); assert.equal(bounds.height, 580);
  await page.getByRole('button', { name: '管理记录', exact: true }).click();
  await page.getByRole('heading', { name: '所有记录' }).waitFor();
  assert.equal(await page.locator('.fluent-manager').evaluate(window => getComputedStyle(window).backgroundColor), 'rgb(244, 241, 243)');
  const manager = await instance.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds());
  assert(manager.width >= 1060 && manager.height >= 720);
  return instance;
}
async function state() { return (await desktop.firstWindow()).evaluate(() => window.pasteboard.getSnapshot()); }
async function until(predicate, message) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const current = await state(); if (predicate(current)) return current;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out: ${message}`);
}
async function writeText(text) { await desktop.evaluate(async ({ clipboard }, value) => { await clipboard.writeText(value); }, text); }
async function openAiSettings(page) {
  await page.getByRole('button', { name: '打开设置', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '偏好设置' });
  await dialog.getByRole('button', { name: '翻译与词库', exact: true }).click();
  return dialog;
}
async function configureAiMode(page, mode, language) {
  const dialog = await openAiSettings(page);
  await dialog.getByLabel('自动处理模式').selectOption(mode);
  if (language) await dialog.getByLabel('默认目标语言').selectOption(language);
  await dialog.getByRole('button', { name: '保存设置', exact: true }).click();
  await page.getByTestId('compact-board').waitFor();
}
try {
  desktop = await launch();
  let page = await desktop.firstWindow();
  assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
  await desktop.evaluate(({ clipboard }) => clipboard.clear());
  await page.evaluate(() => window.pasteboard.clear(true));
  for (const [text, kind] of [
    ['Hello, creative world.', 'text'], ['https://example.com/clipboard', 'url'],
    ['const idea = "make it useful";', 'code'],
  ]) {
    await writeText(text);
    const current = await until(s => s.entries.some(entry => entry.content === text), `capture ${kind}`);
    assert.equal(current.entries.find(entry => entry.content === text).kind, kind);
  }
  await writeText('C:\\Users\\Alice\\Documents\\notes.md');
  const capturedPath = await page.evaluate(() => window.pasteboard.capture());
  assert.equal(capturedPath.captured, true);
  assert.equal((await state()).entries.filter(entry => entry.kind === 'path').length, 1);
  assert.equal((await state()).settings.historyLimit, 0);
  assert.equal((await state()).settings.captureImages, false);
  await page.evaluate(() => window.pasteboard.setWindowMode('compact'));
  await page.getByRole('button', { name: '打开设置', exact: true }).click();
  await page.getByRole('dialog', { name: '偏好设置' }).waitFor();
  assert((await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds())).width >= 1060);
  await page.getByRole('button', { name: '关闭弹窗', exact: true }).click();
  await page.getByTestId('compact-board').waitFor();
  assert.equal((await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds())).width, 400);
  await mkdir('test-results', { recursive: true });
  await page.screenshot({ path: 'test-results/desktop-compact.png' });
  await page.getByRole('button', { name: '管理记录', exact: true }).click();
  console.log('PASS compact 400x580 default, explicit manager/settings resizing, unlimited default');
  console.log('PASS actual system clipboard: text, URL, code, path, automatic capture');

  // Exercise the shipped dictionary through the real main-process IPC, with no API key.
  await writeText('bread');
  const localEntry = (await until(s => s.entries.some(entry => entry.content === 'bread'), 'capture dictionary word')).entries.find(entry => entry.content === 'bread');
  const offline = await page.evaluate(id => window.pasteboard.translate(id, 'zh-CN'), localEntry.id);
  assert.equal(offline.text, '面包'); assert.equal(offline.provider, 'local');
  assert.equal(requests.length, 0, 'Offline translation must not contact the API');
  await page.evaluate(() => window.pasteboard.setWindowMode('compact'));
  const copied = await page.evaluate(id => window.pasteboard.paste(id, true), localEntry.id);
  assert.equal(await desktop.evaluate(async ({ clipboard }) => clipboard.readText()), '面包');
  if (process.platform !== 'win32') assert.equal(copied.pasted, false, 'Linux reports copy-only fallback honestly');
  assert.equal(await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()), false);
  await page.evaluate(() => window.pasteboard.setWindowMode('manager'));
  console.log('PASS shipped offline dictionary → IPC → translation copy; no API request and popup hides');

  await desktop.evaluate(async ({ clipboard, ClipboardItem, nativeImage, app }) => {
    const image = nativeImage.createFromPath(`${app.getAppPath()}/assets/icon.png`).toPNG();
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(image)], { type: 'image/png' }) })]);
  });
  const imageDisabled = await page.evaluate(() => window.pasteboard.capture());
  assert.equal(imageDisabled.captured, false);
  assert.equal((await state()).entries.some(entry => entry.kind === 'image'), false);
  await page.evaluate(async () => { const s = await window.pasteboard.getSnapshot(); await window.pasteboard.saveSettings({ ...s.settings, captureImages: true }); });
  const withImage = await until(s => s.entries.some(entry => entry.kind === 'image'), 'capture original image');
  const image = withImage.entries.find(entry => entry.kind === 'image');
  assert.equal(image.image.width, 256); assert.equal(image.image.height, 256);
  await page.evaluate(id => window.pasteboard.copy(id), image.id);
  assert.equal(await desktop.evaluate(async ({ clipboard }) => clipboard.has('image/png')), true);
  const imageData = await page.evaluate(id => window.pasteboard.getImage(id), image.id);
  assert.match(imageData, /^data:image\/png;base64,/);
  console.log('PASS original-image persistence and native image copy');

  // Exercise both former limits through the real clipboard, without resizing originals.
  await page.evaluate(async () => {
    const s = await window.pasteboard.getSnapshot();
    await window.pasteboard.saveSettings({ ...s.settings, captureEnabled: false });
  });
  const largeImages = [];
  for (const dimensions of [{ width: 2200, height: 2200, noise: true }, { width: 8001, height: 5000, noise: false }]) {
    const original = await desktop.evaluate(async ({ clipboard, ClipboardItem, nativeImage }, dimensions) => {
      const bitmap = Buffer.alloc(dimensions.width * dimensions.height * 4, 255);
      if (dimensions.noise) {
        let seed = 0x12345678;
        for (let offset = 0; offset < bitmap.length; offset += 4) {
          seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
          bitmap.writeUInt32LE((seed | 0xff000000) >>> 0, offset);
        }
      }
      const image = nativeImage.createFromBitmap(bitmap, { width: dimensions.width, height: dimensions.height });
      const png = image.toPNG();
      await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(png)], { type: 'image/png' }) })]);
      return { ...dimensions, bytes: png.length };
    }, dimensions);
    if (dimensions.noise) assert(original.bytes > 12 * 1024 * 1024, 'Fixture must exceed the former 12 MB limit');
    else assert(original.width * original.height > 40_000_000, 'Fixture must exceed the former pixel limit');
    const result = await page.evaluate(() => window.pasteboard.capture());
    assert.equal(result.captured, true);
    const entry = (await state()).entries.find(entry => entry.image?.width === dimensions.width && entry.image?.height === dimensions.height);
    assert(entry, 'Original dimensions are retained');
    if (dimensions.noise) assert(entry.image.bytes > 12 * 1024 * 1024);
    largeImages.push(entry.id);
    const preview = await desktop.evaluate(({ nativeImage }, thumbnail) => nativeImage.createFromDataURL(thumbnail).getSize(), entry.image.thumbnail);
    assert(preview.width <= 400 && preview.height <= 225, 'Only the thumbnail is resized');
    if (dimensions.noise) {
      await page.evaluate(id => window.pasteboard.copy(id), entry.id);
      assert(await desktop.evaluate(async ({ clipboard }) => {
        const items = await clipboard.read();
        const png = await items.find(item => item.types.includes('image/png')).getType('image/png');
        return png.size > 12 * 1024 * 1024;
      }));
    }
  }
  console.log('PASS native capture/copy above 12 MB and capture above 40 million pixels; original sizes retained');

  const count = (await state()).entries.length;
  await desktop.evaluate(async ({ clipboard, ClipboardItem }) => {
    await clipboard.write([new ClipboardItem({ 'text/plain': 'sensitive-not-for-history',
      'electron application/osclipboard;format="org.nspasteboard.ConcealedType"': new Blob(['1']) })]);
  });
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal((await state()).entries.length, count);
  assert.equal((await state()).entries.some(entry => entry.content === 'sensitive-not-for-history'), false);
  console.log('PASS sensitive clipboard marker is excluded');

  await page.evaluate(async () => { const s = await window.pasteboard.getSnapshot(); await window.pasteboard.saveSettings({ ...s.settings, captureEnabled: false }); });
  await writeText('paused entry'); await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal((await state()).entries.some(entry => entry.content === 'paused entry'), false);
  await page.evaluate(async () => { const s = await window.pasteboard.getSnapshot(); await window.pasteboard.saveSettings({ ...s.settings, captureEnabled: true, shortcut: 'CommandOrControl+Alt+P' }); });
  await until(s => s.entries.some(entry => entry.content === 'paused entry'), 'resume capture');
  assert.equal((await state()).shortcutRegistered, true);
  assert.equal(await desktop.evaluate(({ globalShortcut }) => globalShortcut.isRegistered('CommandOrControl+Alt+P')), true);
  assert.equal(await desktop.evaluate(({ globalShortcut }) => globalShortcut.isRegistered('CommandOrControl+Shift+V')), false);
  console.log('PASS pause, resume, and real global shortcut re-registration');

  let current = await state(); const text = current.entries.find(entry => entry.content === 'Hello, creative world.');
  await page.evaluate(async ({ id, endpoint }) => {
    await window.pasteboard.createCategory('翻译素材');
    const s = await window.pasteboard.getSnapshot();
    await window.pasteboard.assignCategory(id, s.categories[0].id);
    await window.pasteboard.pin(id);
    await window.pasteboard.saveSettings({ ...s.settings, apiEndpoint: `${endpoint}/chat/completions`, apiKey: 'test-only-not-a-real-key' });
  }, { id: text.id, endpoint });
  await page.getByRole('button', { name: '查看：Hello, creative world.' }).click();
  await page.getByRole('button', { name: '翻译这段内容' }).click();
  await page.getByTestId('translated-content').getByText('你好，创作的世界。').waitFor();
  assert.equal(requests.length, 1); assert.equal(requests[0].url, '/v1/chat/completions');
  assert.equal(requests[0].method, 'POST'); assert.equal(requests[0].auth, 'Bearer test-only-not-a-real-key');
  assert.equal(requests[0].body.messages[1].content, 'Hello, creative world.');
  assert.equal(requests[0].body.model, 'gpt-4o-mini');
  assert.equal(JSON.stringify(requests[0].body).includes('C:\\Users'), false);
  await page.getByRole('button', { name: '复制译文', exact: true }).click();
  assert.equal(await desktop.evaluate(async ({ clipboard }) => clipboard.readText()), '你好，创作的世界。');
  const persisted = await readFile(join(data, 'history.json'), 'utf8');
  assert.equal(persisted.includes('test-only-not-a-real-key'), false);
  assert.equal(JSON.stringify(await state()).includes('test-only-not-a-real-key'), false);
  await assert.rejects(() => page.evaluate(() => window.pasteboard.getImage('../history.json')));
  console.log('PASS complete translation UI → IPC → local API → persisted result → copy flow; key never exposed in history/snapshot');
  await mkdir('test-results', { recursive: true });
  await page.screenshot({ path: 'test-results/desktop.png' });

  await page.evaluate(() => window.pasteboard.setWindowMode('compact'));
  assert.equal(await page.getByLabel('自动处理模式').count(), 0);
  assert.equal(await page.getByRole('group', { name: '剪贴板 AI 模式' }).count(), 0);
  await writeText('Clipboard contents before enabling AI.');
  await configureAiMode(page, 'answer');
  await until(s => s.settings.clipboardAiMode === 'answer', 'enable answer mode');
  const question = 'What is 3 + 4?';
  const releaseAnswer = holdReply(question);
  await writeText(question);
  await until(s => s.clipboardAi?.state === 'working', 'answer in progress');
  assert.equal(await page.getByText('正在处理新复制的文字…', { exact: true }).count(), 0);
  const workingSettings = await openAiSettings(page);
  await workingSettings.getByText('正在处理新复制的文字…', { exact: true }).waitFor();
  await workingSettings.getByRole('button', { name: '关闭弹窗', exact: true }).click();
  assert.equal(await desktop.evaluate(({ clipboard }) => clipboard.readText()), question);
  releaseAnswer();
  const answered = await until(s => s.clipboardAi?.state === 'ready', 'automatic answer');
  const answer = answered.entries[0];
  assert.equal(answer.content, '3 + 4 = 7.');
  assert.equal(answer.aiResult, 'answer');
  assert(answered.entries.some(entry => entry.content === question && !entry.aiResult), 'The original question stays in history');
  assert.equal(await desktop.evaluate(({ clipboard }) => clipboard.readText()), answer.content);
  await page.getByTestId('compact-record').first().getByText(answer.content, { exact: true }).waitFor();
  assert.equal(await page.getByText('AI 答案', { exact: true }).count(), 0);
  assert.equal(await page.getByText('结果已复制，可以直接粘贴', { exact: true }).count(), 0);
  assert.deepEqual(requests.slice(1).map(({ body }) => body.messages[1].content), [question]);
  assert.match(requests[1].body.messages[0].content, /Answer the user's question/);
  await page.screenshot({ path: 'test-results/desktop-ai-answer.png' });
  await page.evaluate(() => window.pasteboard.setWindowMode('manager'));
  assert.equal(await page.getByRole('button', { name: 'AI 与翻译设置' }).count(), 0);
  const pasteTarget = page.getByRole('textbox', { name: '搜索历史记录' });
  await pasteTarget.press(process.platform === 'darwin' ? 'Meta+V' : 'Control+V');
  assert.equal(await pasteTarget.inputValue(), answer.content);
  await pasteTarget.fill('');
  await page.evaluate(() => window.pasteboard.setWindowMode('compact'));
  await page.evaluate(id => window.pasteboard.copy(id), answer.id);

  const promptQuestion = 'Which settings apply to this reply?';
  const releasePromptQuestion = holdReply(promptQuestion);
  await writeText(promptQuestion);
  await until(s => s.clipboardAi?.state === 'working' && requests.some(({ body }) => body.messages[1].content === promptQuestion), 'pending reply with default prompt');
  const promptSettings = await openAiSettings(page);
  const promptField = promptSettings.getByLabel('作答提示词', { exact: true });
  assert.equal(await promptField.inputValue(), '');
  const customPrompt = '请用英语作答。\n只给出一行结果。';
  await promptField.fill(customPrompt);
  await promptSettings.getByRole('button', { name: '保存设置', exact: true }).click();
  await page.getByTestId('compact-board').waitFor();
  await until(s => s.settings.answerPrompt === customPrompt && !s.clipboardAi, 'save custom prompt and cancel previous reply');
  releasePromptQuestion();
  assert.equal(await desktop.evaluate(({ clipboard }) => clipboard.readText()), promptQuestion);

  const oldQuestion = 'What is the old answer?';
  const newQuestion = 'What is the current answer?';
  const releaseOld = holdReply(oldQuestion);
  await writeText(oldQuestion);
  await until(s => s.clipboardAi?.state === 'working' && requests.some(({ body }) => body.messages[1].content === oldQuestion), 'older pending answer');
  await writeText(newQuestion);
  await until(s => s.clipboardAi?.state === 'ready' && s.entries[0]?.content === replies.get(newQuestion), 'newer answer wins');
  releaseOld();
  assert.equal(await desktop.evaluate(({ clipboard }) => clipboard.readText()), replies.get(newQuestion));
  assert.equal((await state()).entries.some(entry => entry.content === replies.get(oldQuestion)), false);
  assert.equal((await state()).entries.some(entry => entry.content === replies.get(promptQuestion)), false);
  const customRequest = requests.find(({ body }) => body.messages[1].content === newQuestion);
  assert(customRequest.body.messages[0].content.startsWith(customPrompt + '\n\n'));

  // New sensitive clipboard content must survive a reply already in flight.
  const pendingQuestion = 'What is the capital of Japan?';
  const releasePending = holdReply(pendingQuestion);
  await writeText(pendingQuestion);
  await until(s => s.clipboardAi?.state === 'working' && requests.some(({ body }) => body.messages[1].content === pendingQuestion), 'pending answer before a sensitive copy');
  const sensitive = 'private clipboard fixture';
  await desktop.evaluate(async ({ clipboard, ClipboardItem }, text) => {
    await clipboard.write([new ClipboardItem({ 'text/plain': text,
      'electron application/osclipboard;format="org.nspasteboard.ConcealedType"': new Blob(['1']) })]);
  }, sensitive);
  releasePending();
  await until(s => s.clipboardAi?.state === 'ready' && !s.clipboardAi.clipboardUpdated, 'save late result without overwriting newer clipboard');
  assert.equal(await desktop.evaluate(({ clipboard }) => clipboard.readText()), sensitive);
  assert.equal((await state()).entries[0].content, replies.get(pendingQuestion));

  await configureAiMode(page, 'translate', 'ja');
  await until(s => s.settings.clipboardAiMode === 'translate' && s.settings.targetLanguage === 'ja', 'enable Japanese translation');
  const phrase = 'Good morning. See you tomorrow!';
  await writeText(phrase);
  const translated = await until(s => s.clipboardAi?.state === 'ready' && s.entries[0]?.aiResult === 'translate', 'automatic translation');
  assert.equal(translated.entries[0].content, replies.get(phrase));
  assert.equal(await desktop.evaluate(({ clipboard }) => clipboard.readText()), replies.get(phrase));
  const translationRequest = requests.find(({ body }) => body.messages[1].content === phrase);
  assert.match(translationRequest.body.messages[0].content, /日语/);
  assert.equal(translationRequest.body.messages[0].content.includes(customPrompt), false);
  assert.equal(requests.some(({ body }) => body.messages[1].content === sensitive), false);
  assert.deepEqual(requests.slice(1).map(({ body }) => body.messages[1].content), [question, promptQuestion, oldQuestion, newQuestion, pendingQuestion, phrase]);
  await page.getByRole('button', { name: '译文', exact: true }).click();
  await page.getByTestId('compact-record').first().getByText(translated.entries[0].content, { exact: true }).waitFor();
  assert.equal(await page.getByText('AI 译文', { exact: true }).count(), 0);

  const quotaQuestion = 'A request with no quota.';
  await writeText(quotaQuestion);
  await until(s => s.clipboardAi?.state === 'error', 'automatic translation quota error');
  assert.equal(await page.getByText('请求过于频繁或额度不足，请稍后重试。', { exact: true }).count(), 0);
  assert.equal(await desktop.evaluate(({ clipboard }) => clipboard.readText()), quotaQuestion);
  assert.equal((await state()).entries[0].content, quotaQuestion);
  const errorSettings = await openAiSettings(page);
  await errorSettings.getByRole('alert').getByText('请求过于频繁或额度不足，请稍后重试。').waitFor();
  await errorSettings.getByLabel('自动处理模式').selectOption('off');
  await errorSettings.getByRole('button', { name: '保存设置', exact: true }).click();
  await until(s => s.settings.clipboardAiMode === 'off', 'turn AI off');
  await writeText('Clipboard contents after disabling AI.');
  await until(s => s.entries[0]?.content === 'Clipboard contents after disabling AI.', 'normal capture after disabling AI');
  assert.equal(requests.length, 8);
  console.log('PASS default and custom answer prompts, cancellation on prompt changes, and independent translation and clipboard flows');

  await page.evaluate(async () => {
    const { settings } = await window.pasteboard.getSnapshot();
    await window.pasteboard.saveSettings({ ...settings, apiEndpoint: 'https://api.deepseek.com/v1', apiModel: 'deepseek-chat' });
  });
  assert.equal((await state()).hasApiKey, false, 'Changing API endpoints must clear an unreplaced key');
  const recordsList = page.locator('.compact-records');
  for (let reopening = 0; reopening < 2; reopening++) {
    const lastRecord = page.getByTestId('compact-record').last();
    await lastRecord.locator('.fluent-record-body').focus();
    assert(await recordsList.evaluate(list => list.scrollTop > 0), 'Older records must scroll out of the default view');
    await page.evaluate(() => window.pasteboard.windowAction('hide'));
    await page.evaluate(() => window.pasteboard.setWindowMode('compact'));
    await page.waitForFunction(() => document.querySelector('.compact-records')?.scrollTop === 0);
    assert.equal(await page.getByTestId('compact-record').first().getAttribute('class'), 'fluent-record selected');
  }
  console.log('PASS reopening the clipboard twice returns the list and selection to the top');
  await page.evaluate(() => window.pasteboard.windowAction('hide'));
  assert.equal(await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()), false);
  await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].show());
  await desktop.close(); desktop = undefined;

  desktop = await launch(); page = await desktop.firstWindow(); current = await state();
  const restored = current.entries.find(entry => entry.id === text.id);
  assert.equal(restored.pinned, true); assert.equal(restored.categoryId, current.categories[0].id);
  assert.equal(restored.translation.text, '你好，创作的世界。');
  assert.equal(current.entries.find(entry => entry.id === answer.id).aiResult, 'answer');
  assert.equal(current.entries.find(entry => entry.id === translated.entries[0].id).aiResult, 'translate');
  assert.equal(current.settings.shortcut, 'CommandOrControl+Alt+P');
  assert.equal(current.settings.answerPrompt, customPrompt);
  assert.equal(current.entries.find(entry => entry.id === image.id).image.width, 256);
  for (const id of largeImages) assert(current.entries.some(entry => entry.id === id), 'Large original images survive restart');
  if (current.keyStorage === 'session') assert.equal(current.hasApiKey, false);
  const cache = await page.evaluate(() => window.pasteboard.clearCache());
  assert.deepEqual(cache, { pendingImages: 0 });
  assert.deepEqual((await state()).settings, current.settings);
  assert((await state()).entries.some(entry => entry.id === image.id));
  await assert.rejects(() => page.evaluate(() => window.pasteboard.clearHistory({ scope: 'kind', kind: '../history.json', includePinned: true })));
  const images = (await state()).entries.filter(entry => entry.kind === 'image').length;
  const cleanup = await page.evaluate(() => window.pasteboard.clearHistory({ scope: 'kind', kind: 'image', includePinned: false }));
  assert.deepEqual(cleanup, { removed: images, pendingImages: 0 });
  assert.deepEqual(await readdir(join(data, 'images')), []);
  assert((await state()).entries.some(entry => entry.id === text.id && entry.pinned));
  await page.evaluate(() => window.pasteboard.clear(false));
  assert.equal((await state()).entries.length, 1);
  assert.deepEqual(await readdir(join(data, 'images')), []);
  await page.evaluate(() => window.pasteboard.clear(true)); assert.equal((await state()).entries.length, 0);
  console.log('PASS restart restores history, settings, pins, and translations; cache and scoped cleanup respect history, pins, and original image files');
  console.log('All desktop smoke checks passed.');
} catch (error) {
  console.error(output.join('').slice(-6000));
  throw error;
} finally {
  if (desktop) await desktop.close().catch(() => undefined);
  await new Promise(resolve => server.close(resolve));
  await rm(data, { recursive: true, force: true });
}
