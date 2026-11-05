import express from 'express';
import mongoose from 'mongoose';
import crypto from 'node:crypto';
import Menu from '../models/menu.js';
import User from '../models/users.js';
import WeeklyMenuPlan from '../models/weeklyMenuPlan.js';
import '../models/ingredients.js';
import '../models/seasonings.js';
import { isLoggedIn } from '../middleware.js';
import { servicesForGroupMember } from '../utils/groupServices.js';
import { normalizeNutritionTargets } from '../utils/menuNutrition.js';
import { readMealPreferences } from '../utils/aiMenuPreferences.js';
import { buildMenuCandidates, interpretAndRank, requestStructuredAI, planNutritionWeek, planPreferenceWeek, validateNutritionDraft } from '../utils/aiMenuPlanner.js';
import { menuProgress } from '../utils/menuProgress.js';

export const nutritionPlanFingerprint = dayPlans => crypto.createHash('sha256').update(JSON.stringify(
  (dayPlans || []).map(day => ({
    dayIndex: day.dayIndex, date: new Date(day.date).toISOString(), mealType: day.mealType,
    slots: (day.slots || []).map(slot => ({
      menu: String(slot.menu?._id || slot.menu), slotType: slot.slotType,
      servingMultiplier: Number(slot.servingMultiplier ?? 1), dineOut: !!slot.dineOut
    }))
  }))
)).digest('hex');
const candidateFingerprint = candidate => crypto.createHash('sha256').update(JSON.stringify({ ...candidate, score: 0 })).digest('hex');

export function createAiWeekMenuRouter({
  MenuModel = Menu, UserModel = User, PlanModel = WeeklyMenuPlan,
  rank = interpretAndRank, now = () => Date.now()
} = {}) {
  const router = express.Router();
  const active = new Set();
  router.use(isLoggedIn);
  router.use((req, res, next) => {
    if (req.method !== 'GET' && (req.get('sec-fetch-site') === 'cross-site' ||
        (req.get('origin') && req.get('origin') !== `${req.protocol}://${req.get('host')}`))) {
      return res.status(403).json({ error: '同じサイトから操作してください。' });
    }
    next();
  });
  const readSettings = body => {
    const preference = typeof body?.preference === 'string' ? body.preference.trim() : '';
    const mealPreferences = readMealPreferences(body.mealPreferences);
    if (preference.length > 2000 || (!preference && !Object.values(mealPreferences).some(Boolean))) throw new Error('共通または朝昼夕いずれかの要望を2000文字以内で入力してください。');
    const mode = body.mode || 'preference';
    if (!['preference', 'strict'].includes(mode)) throw new Error('提案方法が不正です。');
    return { preference, mealPreferences, mode, targets: normalizeNutritionTargets(body.targets, false) };
  };
  const context = (req, res) => {
    const { groupId, weekStart } = req.body || {};
    if (!mongoose.isValidObjectId(groupId)) throw new Error('グループIDが不正です。');
    const group = (res.locals.userGroups || []).find(group => String(group._id) === String(groupId));
    if (!group || servicesForGroupMember(group, req.user._id).plan === false) {
      const error = new Error('このグループに対する権限がありません。'); error.status = 403; throw error;
    }
    const start = new Date(weekStart);
    if (!weekStart || Number.isNaN(start.getTime())) throw new Error('週の開始日が不正です。');
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - (start.getDay() + 6) % 7);
    const current = new Date(now()); current.setHours(0, 0, 0, 0);
    current.setDate(current.getDate() - (current.getDay() + 6) % 7);
    if (start < current) throw new Error('過去の週にはAI提案を作成できません。');
    if (req.body.replacePlanId && start <= current) throw new Error('現在の週・過去の週は再提案できません。');
    return { groupId: String(groupId), weekStart: start };
  };
  const loadCandidates = async (mode = 'preference') => {
    const docs = await MenuModel.find({ isPrivate: { $ne: true } })
      .select('name kind menu cook junle menuType setType setMenus people material isPrivate ingredients seasoning')
      .populate({ path: 'ingredients.name', select: 'ingredient energy protein lipid carbohydrate unitConversions' })
      .populate({ path: 'seasoning.name', select: 'seasoning energy protein lipid carbohydrate unitConversions' }).lean();
    const candidates = buildMenuCandidates(docs, mode);
    return { candidates, unavailableCount: docs.length - candidates.length };
  };
  const fail = (res, error) => res.status(error.status || 400).json({ error: error.message || 'AI提案を作成できませんでした。' });
  const replacementFor = async (req, scope) => {
    if (!req.body.replacePlanId) return null;
    if (!mongoose.isValidObjectId(req.body.replacePlanId)) throw new Error('再提案するPLANのIDが不正です。');
    const plan = await PlanModel.findOne({ _id: req.body.replacePlanId, group: scope.groupId, weekStart: scope.weekStart }).lean();
    if (!plan) { const error = new Error('対象のPLANが見つかりません。画面を再読み込みしてください。'); error.status = 409; throw error; }
    return { id: String(plan._id), updatedAt: plan.updatedAt ? new Date(plan.updatedAt).toISOString() : null,
      fingerprint: nutritionPlanFingerprint(plan.dayPlans) };
  };

  router.get('/settings', async (req, res) => {
    try {
      const user = await UserModel.findById(req.user._id).select('aiMenuSettings').lean();
      res.json({ settings: user?.aiMenuSettings || { preference: '', targets: {} }, configured: !!process.env.OPENAI_API_KEY });
    } catch { res.status(500).json({ error: '要望を読み込めませんでした。' }); }
  });
  router.post('/settings', async (req, res) => {
    try {
      const settings = readSettings(req.body);
      await UserModel.updateOne({ _id: req.user._id }, { $set: { aiMenuSettings: settings } }, { runValidators: true });
      res.json({ success: true });
    } catch (error) { fail(res, error); }
  });
  router.post('/preview', async (req, res) => {
    const userId = String(req.user._id);
    if (active.has(userId)) return res.status(429).json({ error: 'AI提案を作成中です。完了までお待ちください。' });
    active.add(userId);
    const progress = menuProgress(req, res);
    try {
      const scope = context(req, res);
      const settings = readSettings(req.body);
      const replacement = await replacementFor(req, scope);
      if (!replacement && await PlanModel.exists({ group: scope.groupId, weekStart: scope.weekStart })) {
        return res.status(409).json({ error: 'この週には保存済みPLANがあります。画面を再読み込みしてください。' });
      }
      progress.start();
      // Preferences persist independently of whether a feasible plan can be found.
      await UserModel.updateOne({ _id: req.user._id }, { $set: { aiMenuSettings: settings } }, { runValidators: true });
      const { candidates, unavailableCount } = await loadCandidates(settings.mode);
      if (!candidates.length) throw new Error('提案できるメニューがありません。');
      const ranked = await rank(candidates, settings.preference, settings.targets,
        request => requestStructuredAI({ ...request, signal: progress.signal }),
        { mode: settings.mode, mealPreferences: settings.mealPreferences, signal: progress.signal });
      progress.signal.throwIfAborted();
      const proposed = settings.mode === 'strict' ? planNutritionWeek(ranked.candidates, ranked.targets) : planPreferenceWeek(ranked.candidates);
      const days = validateNutritionDraft(proposed, ranked.candidates, ranked.targets, { mode: settings.mode });
      const token = crypto.randomUUID();
      const usedIds = new Set(days.flatMap(day => day.meals.flatMap(meal => meal.slots.map(slot => slot.menu))));
      req.session.aiMenuDraft = {
        token, userId, groupId: scope.groupId, weekStart: scope.weekStart.toISOString(),
        createdAt: now(), replacement, mealPreferences: settings.mealPreferences, mode: settings.mode, warnings: ranked.warnings || [], preference: settings.preference, targets: ranked.targets, summary: ranked.summary,
        candidateFingerprints: Object.fromEntries(candidates.filter(menu => usedIds.has(menu.id)).map(menu => [menu.id, candidateFingerprint(menu)])), days
      };
      if (req.body.progressStream && typeof req.session.save === 'function') {
        await new Promise((resolve, reject) => req.session.save(error => error ? reject(new Error('提案の保存に失敗しました。再度お試しください。')) : resolve()));
      }
      progress.result({ success: true, token, days, mode: settings.mode, warnings: ranked.warnings || [], targets: ranked.targets, summary: ranked.summary,
        unavailableCount, excludedCount: candidates.length - ranked.candidates.length });
    } catch (error) { progress.error(error); }
    finally { progress.stop(); active.delete(userId); }
  });
  router.post('/apply', async (req, res) => {
    const userId = String(req.user._id);
    if (active.has(userId)) return res.status(429).json({ error: 'AI提案を処理中です。完了までお待ちください。' });
    active.add(userId);
    try {
      const scope = context(req, res);
      const draft = req.session.aiMenuDraft;
      if (!draft || draft.token !== req.body.token || draft.userId !== userId ||
          draft.groupId !== scope.groupId || draft.weekStart !== scope.weekStart.toISOString() ||
          now() - draft.createdAt > 30 * 60 * 1000) throw new Error('提案の有効期限が切れたか、対象が異なります。再提案してください。');
      const replacement = await replacementFor(req, scope);
      if (JSON.stringify(replacement) !== JSON.stringify(draft.replacement || null)) {
        const error = new Error('提案後に対象のPLANが変更されました。画面を再読み込みし、再提案してください。'); error.status = 409; throw error;
      }
      if (!replacement && await PlanModel.exists({ group: scope.groupId, weekStart: scope.weekStart })) {
        return res.status(409).json({ error: 'この週のPLANが既に保存されています。画面を再読み込みしてください。' });
      }
      const mode = draft.mode || 'strict';
      const candidates = (await loadCandidates(mode)).candidates.filter(menu => Object.hasOwn(draft.candidateFingerprints, menu.id));
      if (candidates.some(menu => candidateFingerprint(menu) !== draft.candidateFingerprints[menu.id])) {
        throw new Error('提案後にメニューの材料や栄養値が変更されました。再提案してください。');
      }
      const targets = normalizeNutritionTargets(draft.targets, mode === 'strict');
      const days = validateNutritionDraft(draft.days, candidates, targets, { mode });
      const dayPlans = days.flatMap(day => day.meals.map(meal => {
        const date = new Date(scope.weekStart); date.setDate(date.getDate() + day.dayIndex);
        return { dayIndex: day.dayIndex, date, mealType: meal.mealType, slots: meal.slots };
      }));
      const weekEnd = new Date(scope.weekStart); weekEnd.setDate(weekEnd.getDate() + 6);
      // Only insert; never replace an existing plan's contents.
      const fingerprint = nutritionPlanFingerprint(dayPlans);
      const aiProposal = { token: draft.token, mode, mealPreferences: draft.mealPreferences || {}, warnings: draft.warnings || [], preference: draft.preference, targets, summary: draft.summary,
        days, fingerprint, calculatedAt: new Date(now()) };
      const plan = replacement ? await PlanModel.findOneAndUpdate({
        _id: replacement.id, group: scope.groupId, weekStart: scope.weekStart,
        updatedAt: replacement.updatedAt ? new Date(replacement.updatedAt) : null
      }, { $set: { dayPlans, title: 'AIによる週間献立', description: draft.summary, aiProposal } }, { new: true, runValidators: true })
      : await PlanModel.findOneAndUpdate({ group: scope.groupId, weekStart: scope.weekStart }, {
        $setOnInsert: {
          group: scope.groupId, createdBy: req.user._id, weekStart: scope.weekStart, weekEnd,
          title: 'AIによる週間献立', description: draft.summary, dayPlans,
          aiProposal
        }
      }, { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true });
      if (!plan || plan.aiProposal?.token !== draft.token) return res.status(409).json({ error: 'この週のPLANが他で保存・変更されています。画面を再読み込みしてください。' });
      delete req.session.aiMenuDraft;
      res.json({ success: true, planId: String(plan._id) });
    } catch (error) { fail(res, error); }
    finally { active.delete(userId); }
  });
  return router;
}

export default createAiWeekMenuRouter;
