import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import router from '../routes/apiMeal.js';
import User from '../models/users.js';
import Group from '../models/groups.js';
import Menu from '../models/menu.js';
import Ingredient from '../models/ingredients.js';
import Seasoning from '../models/seasonings.js';

const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret';
const USER_ID = '64b000000000000000000001';
const GROUP_ID = '64b0000000000000000000a1';

// mongoose のクエリチェーン（select/sort/limit/lean）を模したスタブ。
const chain = (result, calls) => {
  const query = {
    select(value) { calls.select = value; return query; },
    sort(value) { calls.sort = value; return query; },
    limit(value) { calls.limit = value; return query; },
    lean() { return Promise.resolve(result); }
  };
  return query;
};

const stubUserAndGroups = () => {
  User.findById = () => chain({ _id: USER_ID, username: 'tester' }, {});
  Group.find = () => chain([{ _id: GROUP_ID, group_name: 'テスト家' }], {});
};

const response = () => ({
  statusCode: 200,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; }
});

const call = async (path, query = {}, token = jwt.sign({ sub: USER_ID }, JWT_SECRET)) => {
  const layer = router.stack.find((l) => l.route?.path === path && l.route.methods.get);
  assert.ok(layer, `route ${path} exists`);
  const handlers = layer.route.stack.map((s) => s.handle);
  const req = { query, headers: token ? { authorization: `Bearer ${token}` } : {} };
  const res = response();
  let index = 0;
  const next = async () => {
    const handler = handlers[index++];
    if (handler) await handler(req, res, next);
  };
  await next();
  return res;
};

test('search endpoints require a bearer token', async () => {
  for (const path of ['/search/facets', '/search/recipes', '/search/ingredients', '/search/seasonings']) {
    const res = await call(path, {}, null);
    assert.equal(res.statusCode, 401, path);
  }
});

test('facets return sorted unique options scoped to accessible group', async () => {
  stubUserAndGroups();
  const distinctCalls = [];
  Menu.distinct = async (field, filter) => {
    distinctCalls.push({ model: 'menu', field, filter });
    return field === 'junle' ? ['和食', '洋食', '和食', ''] : ['主菜', '汁物'];
  };
  Ingredient.distinct = async (field, filter) => {
    distinctCalls.push({ model: 'ingredient', field, filter });
    return ['野菜', '肉類', null];
  };
  Seasoning.distinct = async () => ['基本調味料'];

  const res = await call('/search/facets', { groupId: GROUP_ID });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.recipeGenres, ['洋食', '和食'].sort((a, b) => a.localeCompare(b, 'ja')));
  assert.deepEqual(res.body.recipeKinds, ['主菜', '汁物'].sort((a, b) => a.localeCompare(b, 'ja')));
  assert.equal(res.body.ingredientClassifications.length, 2);
  assert.deepEqual(res.body.seasoningClassifications, ['基本調味料']);

  const menuCall = distinctCalls.find((c) => c.model === 'menu');
  assert.deepEqual(menuCall.filter, { isPrivate: { $ne: true } });
  const ingredientCall = distinctCalls.find((c) => c.model === 'ingredient');
  assert.ok(ingredientCall.filter.$or.some((cond) => cond.group === GROUP_ID));
});

test('recipe search filters by keyword, genre and kind and excludes private menus', async () => {
  stubUserAndGroups();
  const calls = {};
  Menu.find = (filter) => {
    calls.filter = filter;
    return chain([{
      _id: 'm1', name: '肉じゃが', imageUrl: 'https://img/1.jpg', url: 'https://recipe/1',
      junle: '和食', kind: '主菜', menu: '煮物', cook: '煮る', time: '30分'
    }], calls);
  };

  const res = await call('/search/recipes', { q: 'じゃが(', genre: '和食', kind: '主菜' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.recipes, [{
    id: 'm1', name: '肉じゃが', imageUrl: 'https://img/1.jpg', url: 'https://recipe/1',
    genre: '和食', kind: '主菜', category: '煮物', cook: '煮る', time: '30分'
  }]);
  const conditions = calls.filter.$and;
  assert.deepEqual(conditions[0], { isPrivate: { $ne: true } });
  // 正規表現の特殊文字はエスケープされる
  assert.equal(conditions[1].$or[0].name.source, 'じゃが\\(');
  assert.deepEqual(conditions[2], { junle: '和食' });
  assert.deepEqual(conditions[3], { kind: '主菜' });
  assert.equal(calls.limit, 100);
});

test('ingredient search returns details with image and wiki url', async () => {
  stubUserAndGroups();
  const calls = {};
  Ingredient.find = (filter) => {
    calls.filter = filter;
    return chain([{
      _id: 'i1', ingredient: 'にんじん', classification: '野菜', yomi: 'にんじん',
      energy: 35, protein: 0.7, unit: ['本', 'g'], season: ['秋'], month: ['10月'],
      wikiUrl: 'https://ja.wikipedia.org/wiki/ニンジン', imageUrl: 'https://img/carrot.jpg', comment: ''
    }], calls);
  };

  const res = await call('/search/ingredients', { q: 'にんじん', classification: '野菜', groupId: GROUP_ID });
  assert.equal(res.statusCode, 200);
  const [item] = res.body.items;
  assert.equal(item.name, 'にんじん');
  assert.equal(item.energy, 35);
  assert.equal(item.water, null);
  assert.deepEqual(item.units, ['本', 'g']);
  assert.equal(item.wikiUrl, 'https://ja.wikipedia.org/wiki/ニンジン');
  assert.equal(item.imageUrl, 'https://img/carrot.jpg');
  assert.deepEqual(calls.filter.$and[2], { classification: '野菜' });
});

test('seasoning search ignores groups the user cannot access', async () => {
  stubUserAndGroups();
  const calls = {};
  Seasoning.find = (filter) => {
    calls.filter = filter;
    return chain([{ _id: 's1', seasoning: '醤油', classification: '基本調味料' }], calls);
  };

  const res = await call('/search/seasonings', { groupId: 'other-group' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.items[0].name, '醤油');
  assert.deepEqual(res.body.items[0].season, []);
  const scope = calls.filter.$and[0].$or;
  assert.ok(scope.every((cond) => cond.group !== 'other-group'));
});
