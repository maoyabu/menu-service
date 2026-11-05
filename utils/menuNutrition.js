// All source values are per 100 g. Missing values must never become zero.
export const NUTRIENTS = ['energy', 'protein', 'lipid', 'carbohydrate'];
export const numericNutrition = (value) => {
  if ((typeof value !== 'number' && typeof value !== 'string') ||
      (typeof value === 'string' && !value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
};
export const emptyNutrition = () => Object.fromEntries(NUTRIENTS.map(key => [key, 0]));
export const addNutrition = (a, b) => Object.fromEntries(NUTRIENTS.map(key => [key, a[key] + b[key]]));

export function gramsForEntry(entry) {
  const amount = numericNutrition(entry?.amount);
  if (amount === null) return null;
  const unit = String(entry?.unit || '').trim();
  if (unit === 'g' || unit === 'ｇ' || unit === 'グラム') return amount;
  if (unit === 'kg' || unit === '㎏') return amount * 1000;
  // ml, spoons and pieces need the food-specific conversion; do not assume density.
  const conversion = entry?.name?.unitConversions?.find(item => String(item.label).trim() === unit);
  const grams = numericNutrition(conversion?.grams);
  return unit && grams !== null && grams > 0 ? amount * grams : null;
}

export function calculateMenuNutrition(menuId, menus, ancestors = new Set()) {
  const id = String(menuId);
  const menu = menus.get(id);
  if (!menu || menu.isPrivate || ancestors.has(id) || !(numericNutrition(menu.people) > 0)) return null;
  const path = new Set([...ancestors, id]);
  let totals = emptyNutrition();
  const entries = [...(menu.ingredients || []), ...(menu.seasoning || [])];
  for (const entry of entries) {
    const grams = gramsForEntry(entry);
    if (grams === null || !entry.name || typeof entry.name !== 'object') return null;
    for (const key of NUTRIENTS) {
      const value = numericNutrition(entry.name[key]);
      if (value === null) return null;
      totals[key] += value * grams / 100 / Number(menu.people);
    }
  }
  if (menu.menuType === 'set') {
    if (!menu.setMenus?.length) return null;
    // Set components each contribute one person, matching existing shopping-list scaling.
    for (const child of menu.setMenus) {
      const nutrition = calculateMenuNutrition(child?._id || child, menus, path);
      if (!nutrition) return null;
      totals = addNutrition(totals, nutrition);
    }
  } else if (!entries.length) return null;
  return NUTRIENTS.every(key => Number.isFinite(totals[key])) && totals.energy > 0 ? totals : null;
}

export const TARGET_KEYS = ['energyMin', 'energyMax', 'lipidMax', 'proteinMin', 'carbohydrateMax'];
export function normalizeNutritionTargets(input = {}, requireEnergy = true) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('栄養目標が不正です。');
  const targets = {};
  for (const key of TARGET_KEYS) {
    const raw = input[key];
    targets[key] = raw === '' || raw === null || raw === undefined ? null : numericNutrition(raw);
    if (raw !== '' && raw !== null && raw !== undefined &&
        (targets[key] === null || targets[key] > (key.startsWith('energy') ? 10000 : 2000))) {
      throw new Error('栄養目標には範囲内の数値を入力してください。');
    }
  }
  if (requireEnergy && (!(targets.energyMin > 0) || !(targets.energyMax > 0))) {
    throw new Error('1人・1日当たりのカロリー下限と上限を指定してください。');
  }
  if (targets.energyMin !== null && targets.energyMax !== null && targets.energyMin > targets.energyMax) {
    throw new Error('カロリー下限は上限以下にしてください。');
  }
  return targets;
}

export function meetsNutritionTargets(nutrition, targets) {
  return nutrition.energy >= targets.energyMin && nutrition.energy <= targets.energyMax &&
    (targets.lipidMax === null || nutrition.lipid <= targets.lipidMax) &&
    (targets.proteinMin === null || nutrition.protein >= targets.proteinMin) &&
    (targets.carbohydrateMax === null || nutrition.carbohydrate <= targets.carbohydrateMax);
}
