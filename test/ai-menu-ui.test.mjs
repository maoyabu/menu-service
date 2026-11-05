import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import ejs from 'ejs';

const sourceScript = fs.readFileSync(new URL('../public/js/weekMenuSource.js', import.meta.url), 'utf8');
const aiScript = fs.readFileSync(new URL('../public/js/aiWeekMenu.js', import.meta.url), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
function element() {
  const listeners = new Map(); const classes = new Set(['hidden']);
  return { dataset: {}, value: '', textContent: '', innerHTML: '', disabled: false, listeners, children: [],
    appendChild(child) { this.children.push(child); }, replaceChildren() { this.children = []; }, scrollIntoView() {},
    addEventListener(name, fn) { listeners.set(name, fn); },
    dispatchEvent(event) { this.listeners.get(event.type)?.(event); }, focus() {},
    classList: { add: value => classes.add(value), remove: value => classes.delete(value), contains: value => classes.has(value) }
  };
}
function sourceUI({ fetchResponse, loading } = {}) {
  const modal = element(), regen = element(), auto = element(), close = element(), template = element();
  const nodes = { 'wm2-plan-source-modal': modal, 'wm2-regenerate': regen, 'wm2-plan-source-title': element(), 'wm2-plan-source-description': element() };
  modal.querySelector = selector => selector === '[data-source-auto]' ? auto : close;
  modal.querySelectorAll = () => [auto, close, template];
  template.dataset.applyTemplate = 'template-id';
  const calls = [], navigations = [];
  const context = {
    document: { getElementById: id => nodes[id] }, URL,
    CustomEvent: class { constructor(type) { this.type = type; } },
    window: { weekMenuLoading: loading, weekMenuData: { currentGroupId: 'group', weekStartISO: '2026-11-09', planId: 'existing-plan' },
      location: { href: 'https://example.test/users/week-menu?plan=existing-plan', assign: url => navigations.push(url) },
      history: { replaceState() {} }, addEventListener() {} },
    fetch: async (url, options) => { calls.push({ url, body: JSON.parse(options.body) }); return fetchResponse ? fetchResponse() : { ok: true, json: async () => ({ success: true, planId: 'existing-plan' }) }; },
    alert: message => { if (!fetchResponse) assert.fail(message); }
  };
  vm.runInNewContext(sourceScript, context);
  return { modal, regen, auto, calls, navigations,
    select: selector => modal.listeners.get('click')({ target: { closest: value => value === selector ? (selector === '[data-apply-template]' ? template : auto) : null } }) };
}
test('one regeneration click opens the three choices without changing the saved plan', async () => {
  const h = sourceUI(); h.regen.listeners.get('click')();
  assert.equal(h.modal.classList.contains('hidden'), false);
  assert.equal(h.modal.dataset.replacePlanId, 'existing-plan'); assert.equal(h.calls.length, 0);
  await h.select('[data-source-close]');
  assert.equal(h.modal.classList.contains('hidden'), true); assert.equal(h.calls.length, 0);
});

const loadingScript = fs.readFileSync(new URL('../public/js/weekMenuLoading.js', import.meta.url), 'utf8');
function loadingUI() {
  const dialog = element(); dialog.open = false;
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  const attributes = new Map();
  const window = { addEventListener() {} };
  vm.runInNewContext(loadingScript, {
    document: { getElementById: () => dialog, body: { getAttribute: key => attributes.get(key) ?? null,
      setAttribute: (key, value) => attributes.set(key, value), removeAttribute: key => attributes.delete(key) } }, window
  });
  return { loading: window.weekMenuLoading, dialog, attributes };
}
test('preparing dialog blocks Escape and competing actions, and only the owner can release it', () => {
  const h = loadingUI();
  assert.equal(h.loading.start('source'), true); assert.equal(h.dialog.open, true);
  assert.equal(h.attributes.get('aria-busy'), 'true');
  assert.equal(h.loading.start('ai-preview'), false);
  let prevented = false; h.dialog.listeners.get('cancel')({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true); assert.equal(h.dialog.open, true);
  h.loading.end('ai-preview'); assert.equal(h.dialog.open, true);
  h.loading.end('source'); assert.equal(h.dialog.open, false); assert.equal(h.loading.isBusy(), false);
  assert.equal(h.attributes.has('aria-busy'), false);
});
test('automatic and model requests keep the gear message active through navigation and ignore repeat clicks', async () => {
  for (const selector of ['[data-source-auto]', '[data-apply-template]']) {
    const l = loadingUI(); let complete;
    const h = sourceUI({ loading: l.loading, fetchResponse: () => new Promise(resolve => { complete = resolve; }) });
    h.regen.listeners.get('click')();
    const pending = h.select(selector);
    assert.equal(l.dialog.open, true); assert.equal(h.auto.disabled, true);
    await h.select(selector); assert.equal(h.calls.length, 1);
    await h.select('[data-source-close]'); assert.equal(h.modal.classList.contains('hidden'), false);
    complete({ ok: true, json: async () => ({ success: true, planId: 'existing-plan' }) });
    await pending;
    assert.equal(h.navigations.length, 1); assert.equal(l.dialog.open, true);
  }
});
test('failed menu preparation dismisses the blocking message and enables retry', async () => {
  const l = loadingUI();
  const h = sourceUI({ loading: l.loading, fetchResponse: async () => { throw new Error('接続失敗'); } });
  h.regen.listeners.get('click')(); await h.select('[data-source-auto]');
  assert.equal(l.dialog.open, false); assert.equal(h.auto.disabled, false); assert.equal(h.calls.length, 1);
  await h.select('[data-source-auto]'); assert.equal(h.calls.length, 2);
});
async function aiUI(loading) {
  const form = element(), save = element(), status = element(), submit = element(), modal = element(), preview = element();
  form.dataset.settingsOnly = 'false';
  form.elements = Object.fromEntries(['preference', 'mode', 'breakfastPreference', 'lunchPreference', 'dinnerPreference',
    'energyMin', 'energyMax', 'lipidMax', 'proteinMin', 'carbohydrateMax'].map(key => [key, element()]));
  form.querySelector = () => submit; form.reportValidity = () => true;
  modal.querySelectorAll = () => [save, submit, ...Object.values(form.elements)];
  const pending = [], navigations = [];
  const context = {
    document: { createElement: () => element(), getElementById: id => ({ 'wm2-ai-form': form, 'wm2-ai-status': status,
      'wm2-ai-save-settings': save, 'wm2-plan-source-modal': modal, 'wm2-ai-preview': preview })[id] || null },
    URL, TextDecoder, window: { weekMenuLoading: loading, weekMenuData: {},
      location: { href: 'https://example.test/users/week-menu', assign: url => navigations.push(url) } },
    fetch: async (url, options) => options.method === 'GET'
      ? { ok: true, json: async () => ({ configured: true, settings: { preference: '魚中心', targets: {} } }) }
      : new Promise(resolve => pending.push({ url, resolve, body: JSON.parse(options.body) }))
  };
  vm.runInNewContext(aiScript, context); await tick();
  return { form, modal, preview, pending, navigations, status, submit: () => form.listeners.get('submit')({ preventDefault() {} }) };
}
test('AI preview locks the page until ready; adopting the proposal stays locked through navigation', async () => {
  const l = loadingUI(); const h = await aiUI(l.loading);
  const previewRequest = h.submit();
  assert.equal(l.dialog.open, true); assert.equal(h.modal.dataset.aiBusy, 'true');
  await h.submit(); assert.equal(h.pending.length, 1);
  h.pending[0].resolve({ ok: true, json: async () => ({ token: 'draft', mode: 'preference', summary: '魚中心', targets: {
    energyMin: null, energyMax: null, lipidMax: null, proteinMin: null, carbohydrateMax: null
  }, days: [], warnings: [], unavailableCount: 0, excludedCount: 0 }) });
  await previewRequest;
  assert.equal(l.dialog.open, false); assert.equal(h.modal.dataset.aiBusy, 'false');
  const apply = h.preview.children.find(child => child.textContent === 'この提案でPLANを作成');
  const adopting = apply.listeners.get('click')();
  assert.equal(l.dialog.open, true);
  await apply.listeners.get('click')(); assert.equal(h.pending.length, 2);
  h.pending[1].resolve({ ok: true, json: async () => ({ success: true, planId: 'plan' }) });
  await adopting;
  assert.equal(h.navigations.length, 1); assert.equal(l.dialog.open, true);
});
test('failed AI preview releases the page for another attempt', async () => {
  const l = loadingUI(); const h = await aiUI(l.loading);
  const request = h.submit();
  h.pending[0].resolve({ ok: false, json: async () => ({ error: '再試行してください' }) });
  await request;
  assert.equal(l.dialog.open, false); assert.equal(h.modal.dataset.aiBusy, 'false');
  const retry = h.submit(); assert.equal(h.pending.length, 2);
  h.pending[1].resolve({ ok: false, json: async () => ({ error: '再試行してください' }) }); await retry;
});
function streamed(events) {
  const bytes = new TextEncoder().encode(events.map(event => JSON.stringify(event)).join('\n') + '\n');
  let offset = 0;
  return { ok: true, headers: { get: () => 'application/x-ndjson; charset=utf-8' },
    body: { getReader: () => ({
      async read() {
        if (offset >= bytes.length) return { done: true };
        const value = bytes.slice(offset, offset += 5); return { value, done: false };
      }, releaseLock() {}
    }) }
  };
}
test('AI preview consumes split UTF-8 heartbeat chunks until the final result', async () => {
  const l = loadingUI(); const h = await aiUI(l.loading); const pending = h.submit();
  assert.equal(h.pending[0].body.progressStream, true);
  h.pending[0].resolve(streamed([{ type: 'progress' }, { type: 'progress' }, { type: 'result', data: {
    success: true, token: 'draft', mode: 'preference', summary: '魚中心の献立', targets: {
      energyMin: null, energyMax: null, lipidMax: null, proteinMin: null, carbohydrateMax: null
    }, days: [], warnings: [], unavailableCount: 0, excludedCount: 0
  } }]));
  await pending;
  assert.equal(l.dialog.open, false);
  assert.ok(h.preview.children.some(child => child.textContent === '魚中心の献立'));
});
test('stream errors and dropped connections release the page with an actionable message', async () => {
  for (const [events, expected] of [
    [[{ type: 'progress' }, { type: 'error', error: 'モデルIDを確認してください。' }], /モデルID/],
    [[{ type: 'progress' }], /途中で切れました/]
  ]) {
    const l = loadingUI(); const h = await aiUI(l.loading); const pending = h.submit();
    h.pending[0].resolve(streamed(events)); await pending;
    assert.equal(l.dialog.open, false); assert.match(h.status.textContent, expected);
  }
});
test('automatic and model regeneration call only the explicitly selected proposal method', async () => {
  for (const [selector, path] of [['[data-source-auto]', 'regenerate'], ['[data-apply-template]', 'apply-template']]) {
    const h = sourceUI(); h.regen.listeners.get('click')(); await h.select(selector);
    assert.equal(h.calls.length, 1); assert.equal(h.calls[0].url, `/users/week-menu/${path}`);
    assert.equal(h.calls[0].body.replacePlanId, 'existing-plan'); assert.equal(h.navigations.length, 1);
  }
});
test('standalone settings loads and saves all three meal requests without a plan modal or AI API key', async () => {
  const form = element(), save = element(), status = element(), submit = element();
  form.dataset.settingsOnly = 'true';
  form.elements = Object.fromEntries(['preference', 'mode', 'breakfastPreference', 'lunchPreference', 'dinnerPreference',
    'energyMin', 'energyMax', 'lipidMax', 'proteinMin', 'carbohydrateMax'].map(key => [key, element()]));
  form.querySelectorAll = () => [save, submit, ...Object.values(form.elements)];
  form.querySelector = () => submit; form.reportValidity = () => true;
  const calls = [];
  vm.runInNewContext(aiScript, {
    document: { getElementById: id => ({ 'wm2-ai-form': form, 'wm2-ai-status': status, 'wm2-ai-save-settings': save })[id] || null },
    window: {}, fetch: async (url, options) => {
      calls.push({ url, options }); return { ok: true, json: async () => options.method === 'GET'
        ? { configured: false, settings: { preference: '共通', mealPreferences: { breakfast: 'パン', lunch: '弁当', dinner: '魚' }, targets: {} } }
        : { success: true } };
    }
  });
  await tick();
  assert.equal(form.elements.breakfastPreference.value, 'パン');
  assert.equal(form.elements.dinnerPreference.value, '魚');
  form.elements.lunchPreference.value = '麺';
  await save.listeners.get('click')();
  assert.equal(calls.length, 2); assert.equal(calls[1].url, '/users/ai-menu/settings');
  const body = JSON.parse(calls[1].options.body);
  assert.deepEqual(body.mealPreferences, { breakfast: 'パン', lunch: '麺', dinner: '魚' });
  assert.match(status.textContent, /登録しました/);
});
test('settings page renders meal request fields and shared navigation exposes the settings link', () => {
  const filename = new URL('../views/users/aiMenuSettings.ejs', import.meta.url);
  const html = ejs.render(fs.readFileSync(filename, 'utf8'), {}, { filename: filename.pathname });
  for (const meal of ['breakfast', 'lunch', 'dinner']) assert.match(html, new RegExp(`name="${meal}Preference"`));
  assert.match(html, /data-settings-only="true"/);
  const nav = fs.readFileSync(new URL('../views/partials/hamburger-menu.ejs', import.meta.url), 'utf8');
  assert.match(nav, /href="\/users\/ai-menu-settings"/);
});
