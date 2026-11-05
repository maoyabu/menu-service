import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ejs from 'ejs';
import Seasoning from '../models/seasonings.js';
import { createAiWeekMenuRouter, nutritionPlanFingerprint } from '../routes/aiWeekMenu.js';
import { normalizeNutritionTargets } from '../utils/menuNutrition.js';

const groupId = '111111111111111111111111';
const userId = '222222222222222222222222';
const weekStart = '2026-11-09T00:00:00.000Z';
const targets = normalizeNutritionTargets({ energyMin: 1700, energyMax: 1900, lipidMax: 40, proteinMin: 60 });
const food = { ingredient: '食材', energy: 600, protein: 25, lipid: 10, carbohydrate: 80 };
function docs() {
  const base = { _id: 'base', name: '主菜', kind: '主菜', people: 1, ingredients: [{ name: { ...food }, amount: 100, unit: 'g' }], seasoning: [] };
  return [base, { ...structuredClone(base), _id: 'breakfast', name: '朝食', kind: 'モーニングプレート', menu: 'モーニング' },
    ...['lunch', 'dinner'].map(meal => ({ _id: meal, name: meal, kind: '主菜', people: 1, menuType: 'set', setType: [meal], setMenus: ['base'], ingredients: [], seasoning: [] }))];
}
function setup() {
  let menuDocs = docs(); let plan = null; let savedSettings; let writes = 0; let clock = Date.parse('2026-11-05T03:00:00Z'); let rankCalls = 0; let rankOptions;
  const query = value => ({ select() { return this; }, populate() { return this; }, async lean() { return value; } });
  const router = createAiWeekMenuRouter({
    MenuModel: { find: () => query(menuDocs) },
    UserModel: { findById: () => query({ aiMenuSettings: savedSettings }), updateOne: async (_, update) => { savedSettings = update.$set.aiMenuSettings; } },
    PlanModel: {
      exists: async () => plan ? { _id: 'plan' } : null,
      findOne: queryValue => query(plan && String(plan._id) === String(queryValue._id) && String(plan.group) === String(queryValue.group) && new Date(plan.weekStart).getTime() === new Date(queryValue.weekStart).getTime() ? plan : null),
      findOneAndUpdate: async (filter, update) => {
        writes++;
        if (update.$set) {
          if (!plan || String(plan._id) !== String(filter._id) || new Date(plan.updatedAt).getTime() !== new Date(filter.updatedAt).getTime()) return null;
          Object.assign(plan, update.$set); return plan;
        }
        return plan ||= { _id: 'saved-plan', ...update.$setOnInsert };
      }
    },
    now: () => clock,
    rank: async (candidates, preference, target, request, options) => { rankCalls++; rankOptions = options; return { candidates, targets, summary: '脂質控えめ' }; }
  });
  const session = {};
  const req = { user: { _id: userId }, session, body: { groupId, weekStart, mode: 'strict', preference: '脂質を控える', targets },
    method: 'POST', protocol: 'https', get: key => ({ host: 'example.test' })[key], isAuthenticated: () => true };
  const response = () => ({ locals: { userGroups: [{ _id: groupId }] }, statusCode: 200,
    status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
  const call = async (path, request = req, res = response()) => {
    await router.stack.find(layer => layer.route?.path === path && layer.route.methods[request.method.toLowerCase()]).route.stack[0].handle(request, res);
    return res;
  };
  return { router, req, session, call, response, get plan() { return plan; }, set plan(value) { plan = value; },
    get writes() { return writes; }, get rankCalls() { return rankCalls; }, get rankOptions() { return rankOptions; }, get savedSettings() { return savedSettings; },
    set docs(value) { menuDocs = value; }, advance: ms => { clock += ms; } };
}

test('AI endpoints require login and reject cross-site writes', () => {
  const h = setup(); let allowed = false;
  h.router.stack[0].handle({ isAuthenticated: () => false, flash() {} }, { redirect(url) { assert.equal(url, '/user/login'); } }, () => { allowed = true; });
  assert.equal(allowed, false);
  const res = h.response();
  h.router.stack[1].handle({ method: 'POST', get: key => key === 'sec-fetch-site' ? 'cross-site' : null }, res, () => assert.fail());
  assert.equal(res.statusCode, 403);
});
test('cross-group, disabled PLAN permission, invalid date and historical week fail before AI', async () => {
  for (const variant of [
    { body: { groupId: '333333333333333333333333' }, code: 403 },
    { body: { weekStart: 'invalid' }, code: 400 }, { body: { weekStart: '2026-10-01' }, code: 400 },
    { disabled: true, code: 403 }
  ]) {
    const h = setup(); const res = h.response();
    h.req.body = { ...h.req.body, ...variant.body };
    if (variant.disabled) res.locals.userGroups[0].memberServicePermissions = [{ member: userId, services: { plan: false } }];
    await h.call('/preview', h.req, res);
    assert.equal(res.statusCode, variant.code); assert.equal(h.rankCalls, 0); assert.equal(h.writes, 0);
  }
});
test('preferences persist without generating or saving a weekly plan', async () => {
  const h = setup(); const res = await h.call('/settings');
  assert.equal(res.body.success, true); assert.equal(h.savedSettings.preference, '脂質を控える');
  assert.equal(h.writes, 0); assert.equal(h.rankCalls, 0);
  h.req.body.preference = ' '.repeat(5);
  assert.equal((await h.call('/settings')).statusCode, 400);
});
test('preview is a server-owned draft; apply recalculates and saves 21 meals with audit data', async () => {
  const h = setup(); const preview = await h.call('/preview');
  assert.equal(preview.body.success, true); assert.equal(preview.body.days.length, 7); assert.equal(h.writes, 0);
  h.req.body.token = preview.body.token;
  h.req.body.days = []; // Client-supplied plan data is ignored.
  const result = await h.call('/apply');
  assert.equal(result.body.success, true); assert.equal(h.plan.dayPlans.length, 21);
  assert.equal(h.plan.aiProposal.fingerprint, nutritionPlanFingerprint(h.plan.dayPlans));
  assert.equal(h.session.aiMenuDraft, undefined);
  assert.equal((await h.call('/apply')).statusCode, 400); assert.equal(h.writes, 1);
});
test('token, expiry and scope prevent adoption of a different draft', async () => {
  for (const variant of ['token', 'expired', 'scope']) {
    const h = setup(); const preview = await h.call('/preview'); h.req.body.token = preview.body.token;
    if (variant === 'token') h.req.body.token = 'forged';
    if (variant === 'expired') h.advance(31 * 60 * 1000);
    if (variant === 'scope') h.req.body.weekStart = '2026-11-16T00:00:00Z';
    const res = await h.call('/apply'); assert.equal(res.statusCode, 400); assert.equal(h.writes, 0);
  }
});
test('changed nutrition, missing recipes and private recipes require a new proposal', async () => {
  for (const variant of ['nutrition', 'missing', 'private']) {
    const h = setup(); const preview = await h.call('/preview'); h.req.body.token = preview.body.token;
    const updated = docs();
    if (variant === 'nutrition') updated[0].ingredients[0].name.lipid = 100;
    if (variant === 'missing') updated.splice(0, 1);
    if (variant === 'private') updated[0].isPrivate = true;
    h.docs = updated;
    assert.equal((await h.call('/apply')).statusCode, 400); assert.equal(h.writes, 0);
  }
});
test('saved plans are never overwritten in preview or adoption', async () => {
  const h = setup(); const preview = await h.call('/preview'); h.req.body.token = preview.body.token;
  h.plan = { _id: 'existing' };
  assert.equal((await h.call('/apply')).statusCode, 409); assert.equal(h.writes, 0);
  assert.equal((await h.call('/preview')).statusCode, 409); assert.equal(h.rankCalls, 1);
});
test('plan audit fingerprint invalidates nutrition results after menu, portion or dine-out edits', () => {
  const dayPlans = [{ dayIndex: 0, date: weekStart, mealType: 'breakfast', slots: [{ menu: 'a', slotType: 'breakfast-main', servingMultiplier: 1 }] }];
  const original = nutritionPlanFingerprint(dayPlans);
  for (const changes of [{ menu: 'b' }, { servingMultiplier: 2 }, { dineOut: true }]) {
    const edited = structuredClone(dayPlans); Object.assign(edited[0].slots[0], changes);
    assert.notEqual(nutritionPlanFingerprint(edited), original);
  }
});
test('seasoning nutrient schema stores numbers and preserves empty fields as missing', async () => {
  const seasoning = new Seasoning({ seasoning: 'テスト', energy: '100', lipid: '0', protein: '', carbohydrate: '5' });
  await seasoning.validate(); assert.equal(seasoning.energy, 100); assert.equal(seasoning.lipid, 0); assert.equal(seasoning.protein, null);
});
test('new UI templates compile, escape user content, preserve zero and browser script parses', () => {
  for (const file of ['weekMenu2', 'weekMenuCore', 'aiWeekMenuForm', 'aiNutritionSummary', 'aiMenuSettings']) {
    ejs.compile(fs.readFileSync(new URL(`../views/users/${file}.ejs`, import.meta.url), 'utf8'));
  }
  const form = ejs.render(fs.readFileSync(new URL('../views/users/aiWeekMenuForm.ejs', import.meta.url), 'utf8'));
  assert.match(form, /AIによる提案/); assert.match(form, /carbohydrateMax/);
  const summary = ejs.render(fs.readFileSync(new URL('../views/users/aiNutritionSummary.ejs', import.meta.url), 'utf8'), {
    proposal: { summary: '<script>alert(1)</script>', targets, days: [{ dayIndex: 0, nutrition: { energy: 1800, lipid: 30, protein: 75, carbohydrate: 240 } }] }
  });
  assert.match(summary, /&lt;script&gt;/); assert.doesNotMatch(summary, /<script>/);
  const ingredient = ejs.render(fs.readFileSync(new URL('../views/admin/ingredient-edit.ejs', import.meta.url), 'utf8'), { ingredient: { _id: 'test', ingredient: '水', energy: 0, lipid: 0 }, classificationList: [], returnTo: '' });
  assert.match(ingredient, /name="energy"[^>]*value="0"/);
  new vm.Script(fs.readFileSync(new URL('../public/js/aiWeekMenu.js', import.meta.url), 'utf8'));
});


test('default preference proposal uses incomplete recipes and saves without a calorie range', async () => {
  const h = setup();
  delete h.req.body.mode; h.req.body.targets = {};
  const source = docs();
  source.forEach(doc => { doc.ingredients = []; });
  h.docs = source;
  const preview = await h.call('/preview');
  assert.equal(preview.statusCode, 200, preview.body.error);
  assert.equal(preview.body.mode, 'preference');
  assert.ok(preview.body.days.every(day => day.nutrition === null));
  h.req.body.token = preview.body.token;
  const adopted = await h.call('/apply');
  assert.equal(adopted.body.success, true);
  assert.equal(h.plan.aiProposal.mode, 'preference');
  const html = ejs.render(fs.readFileSync(new URL('../views/users/aiNutritionSummary.ejs', import.meta.url), 'utf8'), { proposal: h.plan.aiProposal });
  assert.match(html, /未計算/); assert.match(html, /数値達成は検証していません/);
  assert.doesNotMatch(html, /1日目標：/);
});


test('meal-specific preferences persist and are passed to AI independently', async () => {
  const h = setup();
  h.req.body.preference = '';
  h.req.body.mealPreferences = { breakfast: '朝はパン', lunch: '昼は弁当', dinner: '夜は魚' };
  assert.equal((await h.call('/settings')).body.success, true);
  assert.deepEqual(h.savedSettings.mealPreferences, h.req.body.mealPreferences);
  assert.equal((await h.call('/preview')).body.success, true);
  assert.deepEqual(h.rankOptions.mealPreferences, h.req.body.mealPreferences);
  assert.deepEqual(h.session.aiMenuDraft.mealPreferences, h.req.body.mealPreferences);
  h.req.body.mealPreferences = { breakfast: 'x'.repeat(2001) };
  assert.equal((await h.call('/settings')).statusCode, 400);
});
async function existingPlanHarness() {
  const h = setup();
  const initial = await h.call('/preview'); h.req.body.token = initial.body.token;
  await h.call('/apply');
  h.plan._id = '333333333333333333333333';
  h.plan.updatedAt = new Date('2026-11-05T03:00:00Z');
  h.plan.dayComments = [{ dayIndex: 1, comment: '残すメモ' }];
  h.plan.participants = [{ dayIndex: 1, mealType: 'lunch', users: [userId] }];
  h.req.body.replacePlanId = h.plan._id;
  return h;
}
test('AI regeneration previews without overwriting then replaces the same plan, keeping notes and participants', async () => {
  const h = await existingPlanHarness();
  const oldToken = h.plan.aiProposal.token;
  const preview = await h.call('/preview');
  assert.equal(preview.body.success, true, preview.body.error);
  assert.equal(h.plan.aiProposal.token, oldToken); assert.equal(h.writes, 1);
  h.req.body.token = preview.body.token;
  const adopted = await h.call('/apply');
  assert.equal(adopted.body.planId, h.req.body.replacePlanId);
  assert.equal(h.plan.aiProposal.token, preview.body.token);
  assert.equal(h.plan.dayComments[0].comment, '残すメモ');
  assert.equal(h.plan.participants.length, 1);
});
test('AI replacement rejects wrong-plan scope, concurrent edits, current-week and omitted replacement intent', async () => {
  for (const variant of ['changed', 'wrong', 'omitted', 'current']) {
    const h = await existingPlanHarness();
    const preview = await h.call('/preview'); h.req.body.token = preview.body.token;
    if (variant === 'changed') h.plan.updatedAt = new Date('2026-11-05T04:00:00Z');
    if (variant === 'wrong') h.req.body.replacePlanId = '444444444444444444444444';
    if (variant === 'omitted') delete h.req.body.replacePlanId;
    if (variant === 'current') h.req.body.weekStart = '2026-11-02T00:00:00Z';
    const adopted = await h.call('/apply');
    assert.ok(adopted.statusCode >= 400, variant); assert.equal(h.writes, 1);
  }
});
function streamResponse(h) {
  const res = h.response(); res.chunks = []; res.listeners = {}; res.headers = {};
  res.setHeader = (key, value) => { res.headers[key] = value; };
  res.flushHeaders = () => { res.flushed = true; };
  res.on = (name, listener) => { res.listeners[name] = listener; };
  res.write = chunk => {
    const event = JSON.parse(chunk);
    if (event.type === 'result') assert.equal(res.sessionSaved, true);
    res.chunks.push(event);
  };
  res.end = () => { res.ended = true; res.listeners.close?.(); };
  h.session.save = callback => { res.sessionSaved = true; callback(); };
  return res;
}
test('streaming preview saves its adoptable draft before ending the streamed result', async () => {
  const h = setup(); h.req.body.progressStream = true;
  const res = streamResponse(h); await h.call('/preview', h.req, res);
  assert.equal(res.flushed, true); assert.equal(res.chunks[0].type, 'progress');
  const result = res.chunks.at(-1); assert.equal(result.type, 'result');
  assert.equal(result.data.success, true); assert.equal(result.data.token, h.session.aiMenuDraft.token);
  assert.equal(res.ended, true); assert.equal(h.rankOptions.signal.aborted, false);
  h.req.body.token = result.data.token;
  assert.equal((await h.call('/apply')).body.success, true);
});
test('streamed errors are delivered after headers without breaking retry handling', async () => {
  const h = setup(); h.req.body.progressStream = true; h.docs = [];
  const res = streamResponse(h); await h.call('/preview', h.req, res);
  assert.equal(res.chunks[0].type, 'progress'); assert.equal(res.chunks.at(-1).type, 'error');
  assert.equal(res.ended, true); assert.equal(h.session.aiMenuDraft, undefined);
  h.docs = docs(); const retry = streamResponse(h); await h.call('/preview', h.req, retry);
  assert.equal(retry.chunks.at(-1).type, 'result');
});
