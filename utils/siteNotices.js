// サイト上部に表示する「お知らせ」の保存・取得（accountbook / menu-service / chounaikai で同じ実装）。
// accountbook と menu-service は同じ DB（finance）の site_notices を共有し、menu-service の共通管理から編集する。
import mongoose from 'mongoose';

export const NOTICE_CONTENT_MAX = 1000;
export const INTERVAL_DEFAULT = 5;
export const INTERVAL_MIN = 2;
export const INTERVAL_MAX = 60;
const ACTIVE_LIMIT = 10;

const badRequest = message => Object.assign(new Error(message), { status: 400, expose: true });

export function parseNotice(body = {}) {
  const content = String(body.content ?? '').replace(/\r\n?/g, '\n').trim();
  if (!content) throw badRequest('お知らせの内容を入力してください。');
  if (content.length > NOTICE_CONTENT_MAX) throw badRequest(`お知らせの内容は${NOTICE_CONTENT_MAX}文字以内で入力してください。`);
  const startsAt = new Date(body.startsAt);
  const endsAt = new Date(body.endsAt);
  if (!body.startsAt || Number.isNaN(startsAt.getTime())) throw badRequest('表示開始日時を入力してください。');
  if (!body.endsAt || Number.isNaN(endsAt.getTime())) throw badRequest('表示終了日時を入力してください。');
  if (endsAt <= startsAt) throw badRequest('表示終了日時は表示開始日時より後にしてください。');
  return { content, startsAt, endsAt };
}

export function parseInterval(value) {
  const seconds = Number(value);
  if (!Number.isInteger(seconds) || seconds < INTERVAL_MIN || seconds > INTERVAL_MAX) {
    throw badRequest(`切り替え時間は${INTERVAL_MIN}〜${INTERVAL_MAX}秒の整数で入力してください。`);
  }
  return seconds;
}

export const noticeStatus = (notice, now = new Date()) =>
  notice.endsAt <= now ? 'ended' : notice.startsAt > now ? 'scheduled' : 'active';

const toView = (notice, now) => ({
  id: String(notice._id),
  content: notice.content,
  startsAt: notice.startsAt,
  endsAt: notice.endsAt,
  updatedAt: notice.updatedAt,
  status: noticeStatus(notice, now)
});

export function createSiteNoticeStore({ getDb = () => mongoose.connection.db, notices = 'site_notices', settings = 'site_notice_settings', ttlMs = 30_000 } = {}) {
  const col = name => getDb().collection(name);
  const toId = id => {
    if (!mongoose.Types.ObjectId.isValid(id)) throw Object.assign(new Error('お知らせが見つかりません。'), { status: 404, expose: true });
    return new mongoose.Types.ObjectId(id);
  };
  let cache = null;
  let cachedAt = 0;
  const invalidate = () => { cache = null; cachedAt = 0; };

  const getSettings = async () => {
    const doc = await col(settings).findOne({ _id: 'display' });
    return { intervalSeconds: doc?.intervalSeconds ?? INTERVAL_DEFAULT };
  };

  return {
    invalidate,
    getSettings,
    // 表示中のお知らせ（ページ表示のたびに呼ばれるので短時間キャッシュする）
    async active(now = new Date()) {
      if (cache && now.getTime() - cachedAt < ttlMs) {
        const items = cache.items.filter(item => item.startsAt <= now && item.endsAt > now);
        return { ...cache, items };
      }
      // キャッシュ期間中に開始・終了するものも拾えるよう、少し先まで取得して表示時に絞り込む
      const horizon = new Date(now.getTime() + ttlMs);
      const [docs, display] = await Promise.all([
        col(notices).find({ startsAt: { $lte: horizon }, endsAt: { $gt: now } }).sort({ startsAt: 1, _id: 1 }).limit(ACTIVE_LIMIT).toArray(),
        getSettings()
      ]);
      cache = {
        intervalSeconds: display.intervalSeconds,
        items: docs.map(doc => ({ id: String(doc._id), key: `${doc._id}:${new Date(doc.updatedAt ?? doc.startsAt).getTime()}`, content: doc.content, startsAt: doc.startsAt, endsAt: doc.endsAt }))
      };
      cachedAt = now.getTime();
      return { ...cache, items: cache.items.filter(item => item.startsAt <= now && item.endsAt > now) };
    },
    async list(now = new Date()) {
      const docs = await col(notices).find({}).sort({ startsAt: -1, _id: -1 }).limit(500).toArray();
      return docs.map(doc => toView(doc, now));
    },
    async create(body, userId) {
      const data = parseNotice(body);
      const now = new Date();
      const doc = { ...data, createdAt: now, updatedAt: now, ...(userId ? { createdBy: userId } : {}) };
      const { insertedId } = await col(notices).insertOne(doc);
      invalidate();
      return toView({ _id: insertedId, ...doc }, now);
    },
    async update(id, body, userId) {
      const data = parseNotice(body);
      const now = new Date();
      const result = await col(notices).findOneAndUpdate(
        { _id: toId(id) },
        { $set: { ...data, updatedAt: now, ...(userId ? { updatedBy: userId } : {}) } },
        { returnDocument: 'after', includeResultMetadata: false }
      );
      const doc = result?.value !== undefined && result?.ok !== undefined ? result.value : result;
      if (!doc) throw Object.assign(new Error('お知らせが見つかりません。'), { status: 404, expose: true });
      invalidate();
      return toView(doc, now);
    },
    async remove(id) {
      const { deletedCount } = await col(notices).deleteOne({ _id: toId(id) });
      if (!deletedCount) throw Object.assign(new Error('お知らせが見つかりません。'), { status: 404, expose: true });
      invalidate();
    },
    async saveSettings(body) {
      const intervalSeconds = parseInterval(body?.intervalSeconds);
      await col(settings).updateOne({ _id: 'display' }, { $set: { intervalSeconds, updatedAt: new Date() } }, { upsert: true });
      invalidate();
      return { intervalSeconds };
    }
  };
}

// ページ描画用: res.locals.siteNotices を用意する（失敗してもページは表示する）
export const siteNoticeLocals = store => async (req, res, next) => {
  res.locals.siteNotices = { items: [], intervalSeconds: INTERVAL_DEFAULT };
  if (req.method !== 'GET' || req.path.startsWith('/api/')) return next();
  try { res.locals.siteNotices = await store.active(); }
  catch (error) { console.error('お知らせの取得に失敗:', error.message); }
  next();
};

// menu-service 内で共有するインスタンス（管理画面で更新したらページ表示のキャッシュも即時に消える）
export const siteNoticeStore = createSiteNoticeStore();
