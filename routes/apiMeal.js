import express from 'express';
import jwt from 'jsonwebtoken';
import User from '../models/users.js';
import Group from '../models/groups.js';
import MenuDo from '../models/menuDo.js';
import WeeklyMenuPlan from '../models/weeklyMenuPlan.js';
import MenuApiConfig from '../models/menu_api_config.js';
import Menu from '../models/menu.js';
import Ingredient from '../models/ingredients.js';
import Seasoning from '../models/seasonings.js';

const router = express.Router();
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret';
const TIME_ZONE = 'Asia/Tokyo';

const formatDateKey = (date) => {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  return formatter.format(date);
};

const getDateRangeJST = (dateString) => {
  if (!dateString || !/^\d{4}-\d{2}-\d{2}$/.test(dateString)) return null;
  const start = new Date(`${dateString}T00:00:00+09:00`);
  if (Number.isNaN(start.getTime())) return null;
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return { start, end };
};

const dayIndexForPlan = (plan, targetRange) => {
  const weekStartKey = plan?.weekStart ? formatDateKey(plan.weekStart) : '';
  const weekStartRange = getDateRangeJST(weekStartKey);
  if (!weekStartRange) return null;
  return Math.round((targetRange.start.getTime() - weekStartRange.start.getTime()) / 86_400_000);
};

const groupMealsTemplate = () => ({
  breakfast: [],
  lunch: [],
  dinner: []
});

const normalizeMealType = (value) => {
  if (value === 'breakfast' || value === 'lunch' || value === 'dinner') return value;
  return 'dinner';
};

const buildMenuItem = ({
  id,
  mealType,
  name,
  imageUrl,
  imageUrls,
  url,
  tags,
  source,
  ingredients = [],
  seasonings = []
}) => ({
  id,
  mealType,
  name: name || '',
  imageUrl: imageUrl || '',
  imageUrls: imageUrls || [],
  url: url || '',
  tags: tags || [],
  source,
  ingredients,
  seasonings
});

const normalizeSupplyItems = (menus, field) => {
  const totals = new Map();
  for (const menu of menus.filter(Boolean)) {
    for (const item of menu?.[field] || []) {
      const document = item?.name;
      const name = field === 'ingredients' ? document?.ingredient : document?.seasoning;
      if (!name) continue;
      const unit = String(item?.unit || '').trim();
      const amount = Number(item?.amount);
      const key = `${String(document?._id || name)}:${unit}`;
      const existing = totals.get(key) || {
        id: String(document?._id || key),
        name,
        classification: document?.classification || '',
        amount: 0,
        unit
      };
      if (Number.isFinite(amount)) existing.amount += amount;
      totals.set(key, existing);
    }
  }
  return Array.from(totals.values()).sort((a, b) => a.name.localeCompare(b.name, 'ja'));
};

const suppliesForMenu = (menu) => {
  const componentMenus = menu?.menuType === 'set' && Array.isArray(menu?.setMenus)
    ? [menu, ...menu.setMenus]
    : [menu];
  return {
    ingredients: normalizeSupplyItems(componentMenus, 'ingredients'),
    seasonings: normalizeSupplyItems(componentMenus, 'seasoning')
  };
};

const displayMenusFor = (menu) => {
  if (menu?.menuType === 'set' && Array.isArray(menu?.setMenus) && menu.setMenus.length > 0) {
    return menu.setMenus.filter((component) => component && component._id);
  }
  return menu ? [menu] : [];
};

const buildDisplayMenuItems = ({ menu, idPrefix, mealType, source }) => {
  return displayMenusFor(menu).map((displayMenu, index) => {
    const supplies = suppliesForMenu(displayMenu);
    return buildMenuItem({
      id: `${idPrefix}-${displayMenu._id || index}`,
      mealType,
      name: displayMenu.name || menu?.name || '',
      imageUrl: displayMenu.imageUrl || '',
      imageUrls: [],
      url: displayMenu.url || '',
      tags: parseTags(displayMenu),
      source,
      ingredients: supplies.ingredients,
      seasonings: supplies.seasonings
    });
  });
};

const menuPopulate = {
  path: 'menu',
  select: 'name imageUrl url junle kind menu menuType setMenus ingredients seasoning',
  populate: [
    { path: 'ingredients.name', select: 'ingredient classification' },
    { path: 'seasoning.name', select: 'seasoning classification' },
    {
      path: 'setMenus',
      select: 'name imageUrl url junle kind menu menuType ingredients seasoning',
      populate: [
        { path: 'ingredients.name', select: 'ingredient classification' },
        { path: 'seasoning.name', select: 'seasoning classification' }
      ]
    }
  ]
};

const parseTags = (menu) => {
  if (!menu) return [];
  const tags = [];
  if (menu.junle) tags.push(menu.junle);
  if (menu.kind) tags.push(menu.kind);
  if (menu.menu) tags.push(menu.menu);
  return tags;
};

const authenticateToken = async (req, res, next) => {
  const header = req.headers.authorization || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    console.log('[apiMeal] missing auth header');
    return res.status(401).json({ error: 'unauthorized', message: '認証が必要です' });
  }
  try {
    const payload = jwt.verify(match[1], JWT_SECRET);
    const user = await User.findById(payload.sub).select('username email isAdmin').lean();
    if (!user) {
      console.log('[apiMeal] token user not found', { sub: payload.sub });
      return res.status(401).json({ error: 'unauthorized' });
    }
    req.apiUser = user;
    return next();
  } catch (err) {
    console.log('[apiMeal] token invalid', { message: err?.message || '' });
    return res.status(401).json({ error: 'unauthorized', message: '認証に失敗しました' });
  }
};



router.post('/login', async (req, res) => {
  try {
    const { username, email, identifier, password } = req.body || {};
    if (!password) {
      return res.status(400).json({ error: 'missing_params', message: 'password は必須です' });
    }

    let user = null;
    const identifierValue = String(identifier || username || email || '').trim();
    const normalizedEmail = String(email || '').trim().toLowerCase();

    if (normalizedEmail) {
      user = await User.findOne({ email: normalizedEmail });
    }
    if (!user && identifierValue) {
      if (identifierValue.includes('@')) {
        user = await User.findOne({ email: identifierValue.toLowerCase() });
      }
      if (!user) {
        user = await User.findOne({ username: identifierValue });
      }
    }

    if (!user) {
      return res.status(401).json({ error: 'invalid_credentials', message: 'IDまたはパスワードが違います' });
    }

    if (user.unsubscribe_date) {
      return res.status(403).json({ error: 'unsubscribed', message: '退会済みのためログインできません' });
    }

    const isValid = await new Promise((resolve) => {
      user.authenticate(password, (_err, thisUser, passwordError) => {
        resolve(!passwordError && !!thisUser);
      });
    });

    if (!isValid) {
      return res.status(401).json({ error: 'invalid_credentials', message: 'IDまたはパスワードが違います' });
    }

    const token = jwt.sign({ sub: String(user._id) }, JWT_SECRET, { expiresIn: '7d' });
    return res.json({
      token,
      user: {
        id: String(user._id),
        username: user.username,
        email: user.email,
        displayname: user.displayname || null,
        isAdmin: Boolean(user.isAdmin)
      }
    });
  } catch (err) {
    console.error('api meal login error:', err);
    return res.status(500).json({ error: 'failed', message: err?.message || '' });
  }
});

router.get('/config', async (_req, res) => {
  try {
    const config = await MenuApiConfig.findOne({}).sort({ updatedAt: -1 }).lean();
    return res.json({ url: config?.url || '' });
  } catch (err) {
    return res.status(500).json({ error: 'failed', message: err?.message || '' });
  }
});

router.post('/config', authenticateToken, async (req, res) => {
  try {
    if (!req.apiUser?.isAdmin) {
      return res.status(403).json({ error: 'forbidden', message: '管理者のみ変更できます' });
    }
    const url = String(req.body?.url || '').trim();
    if (!url) {
      return res.status(400).json({ error: 'invalid_url', message: 'url を指定してください' });
    }
    const updated = await MenuApiConfig.findOneAndUpdate(
      {},
      { $set: { url, updatedBy: req.apiUser._id, updatedAt: new Date() } },
      { upsert: true, new: true }
    ).lean();
    return res.json({ url: updated?.url || url });
  } catch (err) {
    return res.status(500).json({ error: 'failed', message: err?.message || '' });
  }
});

const findAccessibleGroups = async (userId) => {
  return Group.find({
    $or: [
      { createdBy: userId },
      { members: userId }
    ]
  })
    .select('group_name')
    .lean();
};

router.get('/groups', authenticateToken, async (req, res) => {
  try {
    const groups = await findAccessibleGroups(req.apiUser._id);
    return res.json({
      groups: groups.map((group) => ({
        id: String(group._id),
        name: group.group_name || 'Group'
      }))
    });
  } catch (err) {
    console.error('api meal groups error:', err);
    return res.status(500).json({ error: 'failed', message: err?.message || '' });
  }
});

router.get('/day', authenticateToken, async (req, res) => {
  try {
    const dateString = String(req.query.date || '').trim();
    const range = getDateRangeJST(dateString);
    if (!range) {
      return res.status(400).json({ error: 'invalid_date', message: 'date は YYYY-MM-DD 形式で指定してください' });
    }

    const todayKey = formatDateKey(new Date());
    const isFuture = dateString > todayKey;

    const selectedGroupId = String(req.query.groupId || '').trim();
    let groups = await findAccessibleGroups(req.apiUser._id);
    if (selectedGroupId) {
      groups = groups.filter((group) => String(group._id) === selectedGroupId);
      if (groups.length === 0) {
        return res.status(403).json({ error: 'forbidden_group', message: '指定されたグループにアクセスできません' });
      }
    }

    const groupIds = groups.map((g) => g._id);
    const groupNameMap = new Map(groups.map((g) => [String(g._id), g.group_name || 'Group']));

    const grouped = new Map();
    const eatenMealTypesByGroup = new Map();
    const eatenMenusByGroupMeal = new Map();
    const ensureGroup = (groupId) => {
      const key = String(groupId);
      if (!grouped.has(key)) {
        grouped.set(key, {
          group: {
            _id: key,
            name: groupNameMap.get(key) || 'Group'
          },
          meals: groupMealsTemplate()
        });
        eatenMealTypesByGroup.set(key, new Set());
        eatenMenusByGroupMeal.set(key, new Map());
      }
      return grouped.get(key);
    };

    if (!isFuture) {
      const records = await MenuDo.find({
        group: { $in: groupIds },
        date: { $gte: range.start, $lt: range.end }
      })
        .populate(menuPopulate)
        .populate('group', 'group_name')
        .lean();

      for (const record of records) {
        const mealType = normalizeMealType(record.mealType);
        const groupId = record.group?._id || record.group;
        const container = ensureGroup(groupId);
        if (record.group?.group_name) {
          container.group.name = record.group.group_name;
        }
        const eatenSet = eatenMealTypesByGroup.get(String(groupId));
        if (eatenSet) {
          eatenSet.add(mealType);
        }
        const menu = record.menu;
        const menuId = menu?._id ? String(menu._id) : '';
        const mealMap = eatenMenusByGroupMeal.get(String(groupId));
        if (mealMap) {
          if (!mealMap.has(mealType)) {
            mealMap.set(mealType, new Set());
          }
          const menuSet = mealMap.get(mealType);
          if (menuSet && menuId) {
            if (menuSet.has(menuId)) {
              continue;
            }
            menuSet.add(menuId);
          }
        }
        const items = buildDisplayMenuItems({
          menu,
          idPrefix: String(record._id),
          mealType,
          source: 'eaten'
        });
        container.meals[mealType].push(...items);
      }
    }

    {
      const plans = await WeeklyMenuPlan.find({
        group: { $in: groupIds },
        weekStart: { $lt: range.end },
        weekEnd: { $gte: range.start }
      })
        .populate('group', 'group_name')
        .populate({ ...menuPopulate, path: 'dayPlans.slots.menu' })
        .lean();

      for (const plan of plans) {
        const groupId = plan.group?._id || plan.group;
        const container = ensureGroup(groupId);
        if (plan.group?.group_name) {
          container.group.name = plan.group.group_name;
        }
        const targetDayIndex = dayIndexForPlan(plan, range);
        const dayPlans = (plan.dayPlans || []).filter((dp) => {
          const matchesDate = dp.date && formatDateKey(dp.date) === dateString;
          const matchesIndex = targetDayIndex !== null && Number(dp.dayIndex) === targetDayIndex;
          return matchesDate || matchesIndex;
        });
        for (const dayPlan of dayPlans) {
          const mealType = normalizeMealType(dayPlan.mealType);
          for (const slot of dayPlan.slots || []) {
            if (slot.dineOut) {
              const item = buildMenuItem({
                id: `${plan._id}-${dayPlan.dayIndex}-${mealType}-${slot.slotType}`,
                mealType,
                name: slot.dineOutName || '外食',
                imageUrl: '',
                url: slot.dineOutUrl || '',
                tags: [],
                source: 'planned'
              });
              container.meals[mealType].push(item);
            } else if (slot.menu) {
              const menu = slot.menu;
              const menuId = menu?._id ? String(menu._id) : '';
              const mealMap = eatenMenusByGroupMeal.get(String(groupId));
              const menuSet = mealMap?.get(mealType);
              if (menuId && menuSet?.has(menuId)) {
                continue;
              }
              const items = buildDisplayMenuItems({
                menu,
                idPrefix: `${plan._id}-${dayPlan.dayIndex}-${mealType}`,
                mealType,
                source: 'planned'
              });
              container.meals[mealType].push(...items);
            }
          }
        }
      }
    }

    const groupsPayload = Array.from(grouped.values())
      .map((entry) => {
        const meals = entry.meals;
        const sortByName = (a, b) => (a.name || '').localeCompare(b.name || '');
        meals.breakfast.sort(sortByName);
        meals.lunch.sort(sortByName);
        meals.dinner.sort(sortByName);
        return entry;
      })
      .filter((entry) => (
        entry.meals.breakfast.length > 0 ||
        entry.meals.lunch.length > 0 ||
        entry.meals.dinner.length > 0
      ));

    return res.json({
      date: dateString,
      isFuture,
      groups: groupsPayload
    });
  } catch (err) {
    console.error('api meal error:', err);
    return res.status(500).json({ error: 'failed', message: err?.message || '' });
  }
});

// ---- 検索API（iOSアプリの検索画面用） ----

const SEARCH_LIMIT = 100;

const escapeRegex = (text) => String(text || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const sortedUnique = (values) => Array.from(new Set(values.filter(Boolean).map(String)))
  .sort((a, b) => a.localeCompare(b, 'ja'));

// 共通マスタ + 指定グループ専用データを対象にする。グループはアクセス権を確認する。
const supplyScopeFor = async (userId, groupIdParam) => {
  const groupId = String(groupIdParam || '').trim();
  const globalScope = [{ group: { $exists: false } }, { group: null }];
  if (!groupId) return { $or: globalScope };
  const groups = await findAccessibleGroups(userId);
  const accessible = groups.some((group) => String(group._id) === groupId);
  return { $or: accessible ? [...globalScope, { group: groupId }] : globalScope };
};

const numberOrNull = (value) => (Number.isFinite(value) ? value : null);

const toSupplyDetail = (doc, nameField) => ({
  id: String(doc._id),
  name: doc[nameField] || '',
  classification: doc.classification || '',
  yomi: doc.yomi || '',
  energy: numberOrNull(doc.energy),
  water: numberOrNull(doc.water),
  protein: numberOrNull(doc.protein),
  lipid: numberOrNull(doc.lipid),
  carbohydrate: numberOrNull(doc.carbohydrate),
  units: Array.isArray(doc.unit) ? doc.unit.filter(Boolean) : [],
  season: Array.isArray(doc.season) ? doc.season.filter(Boolean) : [],
  month: Array.isArray(doc.month) ? doc.month.filter(Boolean) : [],
  wikiUrl: doc.wikiUrl || '',
  imageUrl: doc.imageUrl || '',
  comment: doc.comment || ''
});

// 検索条件の選択肢（レシピのジャンル・種類、食材・調味料の分類）
router.get('/search/facets', authenticateToken, async (req, res) => {
  try {
    const scope = await supplyScopeFor(req.apiUser._id, req.query.groupId);
    const publicMenu = { isPrivate: { $ne: true } };
    const [junles, kinds, ingredientClasses, seasoningClasses] = await Promise.all([
      Menu.distinct('junle', publicMenu),
      Menu.distinct('kind', publicMenu),
      Ingredient.distinct('classification', scope),
      Seasoning.distinct('classification', scope)
    ]);
    return res.json({
      recipeGenres: sortedUnique(junles),
      recipeKinds: sortedUnique(kinds),
      ingredientClassifications: sortedUnique(ingredientClasses),
      seasoningClassifications: sortedUnique(seasoningClasses)
    });
  } catch (err) {
    console.error('api meal search facets error:', err);
    return res.status(500).json({ error: 'failed', message: err?.message || '' });
  }
});

// レシピ検索：フリーワード / ジャンル(junle) / 種類(kind)
router.get('/search/recipes', authenticateToken, async (req, res) => {
  try {
    const keyword = String(req.query.q || '').trim();
    const genre = String(req.query.genre || '').trim();
    const kind = String(req.query.kind || '').trim();
    const filters = [{ isPrivate: { $ne: true } }];
    if (keyword) {
      const rx = new RegExp(escapeRegex(keyword), 'i');
      filters.push({ $or: [{ name: rx }, { yomi: rx }, { menu: rx }, { cook: rx }] });
    }
    if (genre) filters.push({ junle: genre });
    if (kind) filters.push({ kind });

    const menus = await Menu.find({ $and: filters })
      .select('name imageUrl url junle kind menu cook time')
      .sort({ yomi: 1, name: 1 })
      .limit(SEARCH_LIMIT)
      .lean();

    return res.json({
      recipes: menus.map((menu) => ({
        id: String(menu._id),
        name: menu.name || '',
        imageUrl: menu.imageUrl || '',
        url: menu.url || '',
        genre: menu.junle || '',
        kind: menu.kind || '',
        category: menu.menu || '',
        cook: menu.cook || '',
        time: menu.time || ''
      }))
    });
  } catch (err) {
    console.error('api meal search recipes error:', err);
    return res.status(500).json({ error: 'failed', message: err?.message || '' });
  }
});

const supplySearchHandler = (Model, nameField) => async (req, res) => {
  try {
    const keyword = String(req.query.q || '').trim();
    const classification = String(req.query.classification || '').trim();
    const filters = [await supplyScopeFor(req.apiUser._id, req.query.groupId)];
    if (keyword) {
      const rx = new RegExp(escapeRegex(keyword), 'i');
      filters.push({ $or: [{ [nameField]: rx }, { yomi: rx }] });
    }
    if (classification) filters.push({ classification });

    const docs = await Model.find({ $and: filters })
      .select(`${nameField} classification yomi energy water protein lipid carbohydrate unit season month wikiUrl imageUrl comment`)
      .sort({ yomi: 1, [nameField]: 1 })
      .limit(SEARCH_LIMIT)
      .lean();

    return res.json({ items: docs.map((doc) => toSupplyDetail(doc, nameField)) });
  } catch (err) {
    console.error(`api meal search ${nameField} error:`, err);
    return res.status(500).json({ error: 'failed', message: err?.message || '' });
  }
};

// 食材検索：フリーワード / 分類
router.get('/search/ingredients', authenticateToken, supplySearchHandler(Ingredient, 'ingredient'));

// 調味料検索：フリーワード / 分類
router.get('/search/seasonings', authenticateToken, supplySearchHandler(Seasoning, 'seasoning'));

export default router;
