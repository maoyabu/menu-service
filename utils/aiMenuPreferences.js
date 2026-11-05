export const MEAL_TYPES = ['breakfast', 'lunch', 'dinner'];
export const MEAL_LABELS = { breakfast: '朝食', lunch: '昼食', dinner: '夕食' };

export function readMealPreferences(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('食事ごとの要望が不正です。');
  return Object.fromEntries(MEAL_TYPES.map(meal => {
    const text = value[meal] ?? '';
    if (typeof text !== 'string' || text.trim().length > 2000) throw new Error(`${MEAL_LABELS[meal]}の要望は2000文字以内で入力してください。`);
    return [meal, text.trim()];
  }));
}

export const candidatesForMeal = (candidates, meal) => candidates
  .filter(menu => !(menu.excludedMeals || []).includes(meal))
  .map(menu => ({ ...menu, score: menu.mealScores?.[meal] ?? menu.score }));
