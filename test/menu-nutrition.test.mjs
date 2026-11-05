import test from 'node:test';
import assert from 'node:assert/strict';
import { numericNutrition, gramsForEntry, calculateMenuNutrition, normalizeNutritionTargets, meetsNutritionTargets } from '../utils/menuNutrition.js';
import { buildMenuCandidates, buildNutritionCandidates, planPreferenceWeek, interpretAndRank, planNutritionWeek, validateNutritionDraft, requestStructuredAI } from '../utils/aiMenuPlanner.js';
import { nutritionTypeUpdates } from '../seeds/normalizeNutrition.js';

const food = (overrides = {}) => ({ ingredient: '食材', energy: 200, protein: 10, lipid: 5, carbohydrate: 30, unitConversions: [{ label: '個', grams: 50 }], ...overrides });
const recipe = (id, overrides = {}) => ({ _id: id, name: id, people: 2, kind: '主菜', menuType: 'single', ingredients: [{ name: food(), amount: 4, unit: '個' }], seasoning: [], ...overrides });
const byId = docs => new Map(docs.map(doc => [String(doc._id), doc]));
export const targets = normalizeNutritionTargets({ energyMin: 1700, energyMax: 1900, lipidMax: 40, proteinMin: 60 });
export const mealDocs = () => {
  const base = recipe('base', { people: 1, ingredients: [{ name: food({ energy: 600, protein: 25, lipid: 10, carbohydrate: 80 }), amount: 100, unit: 'g' }] });
  return [
    recipe('breakfast', { ...base, _id: 'breakfast', name: '朝ごはん', kind: 'モーニングプレート', menu: 'モーニング' }),
    base,
    recipe('lunch', { menuType: 'set', setType: ['lunch'], setMenus: ['base'], ingredients: [] }),
    recipe('dinner', { menuType: 'set', setType: ['dinner'], setMenus: ['base'], ingredients: [] })
  ];
};

test('nutrition numbers preserve zero and reject missing, negative, nonfinite and coercible objects', () => {
  for (const input of [undefined, null, '', ' ', '不明', -1, Infinity, NaN, false, [], {}]) assert.equal(numericNutrition(input), null);
  assert.equal(numericNutrition('0'), 0); assert.equal(numericNutrition('2.5'), 2.5);
});
test('food-specific unit conversions are required for ml, pieces and spoons', () => {
  assert.equal(gramsForEntry({ amount: 2, unit: '個', name: food() }), 100);
  assert.equal(gramsForEntry({ amount: 0.2, unit: 'kg' }), 200);
  assert.equal(gramsForEntry({ amount: 3, unit: 'ml', name: food() }), null);
  assert.equal(gramsForEntry({ amount: null, unit: 'g' }), null);
  assert.equal(gramsForEntry({ amount: 0, unit: 'g' }), 0);
});
test('per-person nutrition includes seasoning and divides each recipe by its registered people', () => {
  const menu = recipe('meal', { seasoning: [{ name: food({ energy: '100', lipid: '0' }), amount: 20, unit: 'g' }] });
  const result = calculateMenuNutrition('meal', byId([menu]));
  assert.deepEqual(result, { energy: 210, protein: 11, lipid: 5, carbohydrate: 33 });
});
test('sets sum child per-person values and own ingredients without double dividing', () => {
  const a = recipe('a'); const b = recipe('b', { people: 4 });
  const set = recipe('set', { people: 10, menuType: 'set', setMenus: ['a', 'b'], ingredients: [{ name: food(), amount: 100, unit: 'g' }] });
  assert.equal(calculateMenuNutrition('set', byId([a, b, set])).energy, 320);
});
test('missing nutrient, amount, conversion, invalid people, private and missing children are excluded', () => {
  const variants = [
    { ingredients: [{ name: food({ lipid: null }), amount: 100, unit: 'g' }] },
    { ingredients: [{ name: food(), amount: null, unit: 'g' }] },
    { ingredients: [{ name: food(), amount: 1, unit: '大さじ' }] },
    { ingredients: [{ name: null, amount: 1, unit: 'g' }] },
    { people: 0 }, { people: null }, { isPrivate: true }, { ingredients: [] },
    { menuType: 'set', ingredients: [], setMenus: ['missing'] }
  ];
  for (const variant of variants) {
    const menu = recipe('meal', variant);
    assert.equal(calculateMenuNutrition('meal', byId([menu])), null, JSON.stringify(variant));
  }
  const child = recipe('child', { isPrivate: true });
  const set = recipe('set', { menuType: 'set', ingredients: [], setMenus: ['child'] });
  assert.equal(calculateMenuNutrition('set', byId([child, set])), null);
});
test('nested set cycles are excluded', () => {
  const a = recipe('a', { menuType: 'set', ingredients: [], setMenus: ['b'] });
  const b = recipe('b', { menuType: 'set', ingredients: [], setMenus: ['a'] });
  assert.equal(calculateMenuNutrition('a', byId([a, b])), null);
});
test('migration is idempotent and never converts a valid zero to missing', () => {
  const source = { energy: '0', protein: '1.2', lipid: '', carbohydrate: '不明', water: 50 };
  const changes = nutritionTypeUpdates(source);
  assert.deepEqual(changes, { energy: 0, protein: 1.2, lipid: null, carbohydrate: null });
  assert.deepEqual(nutritionTypeUpdates({ ...source, ...changes }), {});
});
test('target validation rejects invalid ranges and requires explicit calorie bounds', () => {
  assert.throws(() => normalizeNutritionTargets({}), /カロリー/);
  assert.throws(() => normalizeNutritionTargets({ energyMin: 2000, energyMax: 1000 }), /下限/);
  assert.throws(() => normalizeNutritionTargets({ lipidMax: [] }, false), /数値/);
  assert.throws(() => normalizeNutritionTargets({ energyMin: -1 }, false), /数値/);
});
test('AI text targets are merged with explicit numeric targets and all candidates are scored', async () => {
  const candidates = buildNutritionCandidates(mealDocs()); let calls = 0;
  const result = await interpretAndRank(candidates, '脂質を控える', { energyMin: 1700, energyMax: 1900 }, async request => {
    calls++;
    if (request.name === 'meal_preferences') return { summary: '脂質を控える', targets: { energyMin: 1500, energyMax: 1800, lipidMax: 40 }, unsupported: [] };
    return { scores: request.input.menus.map(menu => ({ id: menu.id, score: 90, exclude: menu.id === 'base' })) };
  });
  assert.equal(calls, 2); assert.equal(result.targets.energyMin, 1700); assert.equal(result.targets.energyMax, 1900);
  assert.equal(result.targets.lipidMax, 40); assert.equal(result.candidates.length, 3);
});
test('AI omission, duplicate/unknown IDs and unsupported requirements fail closed', async () => {
  const candidates = buildNutritionCandidates(mealDocs());
  for (const scores of [[], [{ id: 'invented', score: 100, exclude: false }],
    candidates.map(menu => ({ id: menu.id, score: NaN, exclude: false }))]) {
    await assert.rejects(interpretAndRank(candidates, '希望', targets, async request => request.name === 'meal_preferences'
      ? { summary: '希望', targets: {}, unsupported: [] } : { scores }), /評価/);
  }
  await assert.rejects(interpretAndRank(candidates, '塩分を制限', targets, async () => ({ summary: '', targets: {}, unsupported: ['塩分'] })), /塩分/);
});
test('all eligible candidates are evaluated across batches, without silently truncating', async () => {
  const candidates = Array.from({ length: 205 }, (_, i) => ({ id: String(i), nutrition: {} }));
  const batches = [];
  const result = await interpretAndRank(candidates, '希望', targets, async request => {
    if (request.name === 'meal_preferences') return { summary: '希望', targets: {}, unsupported: [] };
    batches.push(request.input.menus.length);
    return { scores: request.input.menus.map(menu => ({ id: menu.id, score: 50, exclude: false })) };
  });
  assert.deepEqual(batches, [40, 40, 40, 40, 40, 5]); assert.equal(result.candidates.length, 205);
});
test('seven days include exactly breakfast lunch dinner and individually meet every target', () => {
  const candidates = buildNutritionCandidates(mealDocs());
  const days = planNutritionWeek(candidates, targets);
  assert.equal(days.length, 7);
  for (const day of days) {
    assert.deepEqual(day.meals.map(meal => meal.mealType), ['breakfast', 'lunch', 'dinner']);
    assert.ok(meetsNutritionTargets(day.nutrition, targets));
    assert.equal(day.nutrition.energy, 1800);
  }
  assert.deepEqual(validateNutritionDraft(days, candidates, targets), days);
});
test('composed meals include staple main side; impossible targets and missing meal candidates fail', () => {
  const docs = [recipe('rice', { kind: '主食' }), recipe('main'), recipe('side', { kind: '副菜' })];
  const candidates = buildNutritionCandidates(docs);
  const days = planNutritionWeek(candidates, { ...targets, lipidMax: 50 });
  assert.ok(days.every(day => day.meals.every(meal => meal.slots.length === 3)));
  assert.throws(() => planNutritionWeek(candidates, { ...targets, energyMin: 9000, energyMax: 9500 }), /探索範囲/);
  assert.throws(() => planNutritionWeek([], targets), /候補が不足/);
});
test('draft validation detects day count, unknown IDs, quantities and daily goal failures', () => {
  const candidates = buildNutritionCandidates(mealDocs());
  const days = planNutritionWeek(candidates, targets);
  assert.throws(() => validateNutritionDraft(days.slice(1), candidates, targets), /7日/);
  const changed = structuredClone(days); changed[0].meals[0].slots[0].servingMultiplier = 0.1;
  assert.throws(() => validateNutritionDraft(changed, candidates, targets), /分量/);
  assert.throws(() => validateNutritionDraft(days, candidates.filter(menu => menu.id !== 'lunch'), targets), /候補/);
  assert.throws(() => validateNutritionDraft(days, candidates, { ...targets, energyMin: 1801 }), /栄養目標/);
});
test('Responses API uses strict JSON schema, no storage and safe error messages', async () => {
  const before = { key: process.env.OPENAI_API_KEY, model: process.env.OPENAI_MENU_MODEL };
  process.env.OPENAI_API_KEY = 'test-key'; process.env.OPENAI_MENU_MODEL = 'test-model';
  try {
    const result = await requestStructuredAI({ instructions: 'test', input: {}, schema: {}, name: 'test' }, async (url, body, config) => {
      assert.equal(url, 'https://api.openai.com/v1/responses'); assert.equal(body.store, false);
      assert.equal(body.text.format.strict, true); assert.equal(config.timeout, 60000);
      return { data: { status: 'completed', output: [{ content: [{ type: 'output_text', text: '{"ok":true}' }] }] } };
    });
    assert.deepEqual(result, { ok: true });
    await assert.rejects(requestStructuredAI({}, async () => { throw new Error('secret-key'); }), error => !error.message.includes('secret-key'));
    delete process.env.OPENAI_API_KEY;
    await assert.rejects(requestStructuredAI({}), /接続設定/);
  } finally {
    for (const [env, value] of [['OPENAI_API_KEY', before.key], ['OPENAI_MENU_MODEL', before.model]]) {
      if (value === undefined) delete process.env[env]; else process.env[env] = value;
    }
  }
});


test('preference mode includes named menus with missing nutrition; strict mode excludes them', () => {
  const docs = [recipe('rice', { kind: '主食', ingredients: [] }), recipe('main', { ingredients: [] }), recipe('side', { kind: '副菜', ingredients: [] })];
  assert.equal(buildNutritionCandidates(docs).length, 0);
  const candidates = buildMenuCandidates(docs);
  assert.equal(candidates.length, 3);
  const days = planPreferenceWeek(candidates);
  assert.equal(days.length, 7);
  assert.ok(days.every(day => day.nutrition === null && day.meals.length === 3));
  assert.deepEqual(validateNutritionDraft(days, candidates, {}, { mode: 'preference' }), days);
  assert.throws(() => validateNutritionDraft(days, candidates, targets), /栄養目標/);
});
test('preference mode accepts only a request, requires each supplied ID in schema and retries omissions', async () => {
  const candidates = buildNutritionCandidates(mealDocs());
  let evaluations = 0;
  const result = await interpretAndRank(candidates, '脂質控えめ', {}, async request => {
    if (request.name === 'meal_preferences') return { summary: '脂質控えめ', targets: {}, unsupported: [] };
    evaluations++;
    assert.deepEqual(request.schema.properties.scores.required, request.input.menus.map(menu => menu.id));
    const menus = evaluations === 1 ? request.input.menus.slice(1) : request.input.menus;
    return { scores: Object.fromEntries(menus.map(menu => [menu.id, { score: 90, exclude: false }])) };
  }, { mode: 'preference' });
  assert.equal(evaluations, 2); assert.equal(result.candidates.length, candidates.length);
  assert.equal(result.targets.energyMin, null);
});
test('persistent partial evaluation omits only unscored menus and reports a warning', async () => {
  const candidates = buildNutritionCandidates(mealDocs());
  const result = await interpretAndRank(candidates, '要望', targets, async request => request.name === 'meal_preferences'
    ? { summary: '要望', targets: {}, unsupported: [] }
    : { scores: request.input.menus.filter(menu => menu.id !== 'base').map(menu => ({ id: menu.id, score: 80, exclude: false })) });
  assert.equal(result.candidates.length, candidates.length - 1);
  assert.equal(result.unevaluatedCount, 1); assert.match(result.warnings[0], /1件/);
});


test('breakfast lunch dinner requests get independent AI scores and exclusions in both planners', async () => {
  const meals = ['breakfast', 'lunch', 'dinner'];
  const candidates = meals.map(meal => ({ id: meal, name: meal, kind: '主菜', menuType: 'set',
    setType: ['morning', 'lunch', 'dinner'], score: 50,
    nutrition: { energy: 600, protein: 25, lipid: 10, carbohydrate: 80 } }));
  const preferences = { breakfast: 'パン', lunch: 'お弁当', dinner: '魚' };
  const result = await interpretAndRank(candidates, '', targets, async request => {
    assert.deepEqual(request.input.mealPreferences, preferences);
    if (request.name === 'meal_preferences') return { summary: '朝パン・昼弁当・夜魚', targets: {}, unsupported: [] };
    return { scores: Object.fromEntries(request.input.menus.map(menu => [menu.id,
      Object.fromEntries(meals.map(meal => [meal, { score: menu.id === meal ? 100 : 10, exclude: menu.id !== meal }]))])) };
  }, { mode: 'preference', mealPreferences: preferences });
  for (const days of [planPreferenceWeek(result.candidates), planNutritionWeek(result.candidates, targets)]) {
    assert.ok(days.every(day => day.meals.every(meal => meal.slots.every(slot => slot.menu === meal.mealType))));
    validateNutritionDraft(days, result.candidates, targets);
    const changed = structuredClone(days); changed[0].meals[0].slots[0].menu = 'dinner';
    assert.throws(() => validateNutritionDraft(changed, result.candidates, targets), /候補/);
  }
});
