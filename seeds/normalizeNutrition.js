import mongoose from 'mongoose';
import dotenv from 'dotenv';
import { pathToFileURL } from 'node:url';
import { numericNutrition } from '../utils/menuNutrition.js';

const fields = ['energy', 'water', 'protein', 'lipid', 'carbohydrate'];
export function nutritionTypeUpdates(doc) {
  const changes = {};
  for (const key of fields) {
    if (doc[key] === undefined || doc[key] === null) continue;
    const value = numericNutrition(doc[key]);
    if (typeof doc[key] !== 'number' || value === null) changes[key] = value;
  }
  return changes;
}

async function main() {
  dotenv.config({ quiet: true });
  const apply = process.argv.includes('--apply');
  // Match the application's existing local database fallback.
  await mongoose.connect(process.env.MONGODB_URI || 'mongodb://192.168.1.230:27017/finance', { serverSelectionTimeoutMS: 5000 });
  try {
    for (const name of ['ingredients', 'seasonings']) {
      const collection = mongoose.connection.collection(name);
      let scanned = 0, changed = 0, missing = 0;
      const cursor = collection.find({}, { projection: Object.fromEntries(fields.map(key => [key, 1])) });
      for await (const doc of cursor) {
        scanned++;
        const updates = nutritionTypeUpdates(doc);
        if (!Object.keys(updates).length) continue;
        changed++;
        missing += Object.values(updates).filter(value => value === null).length;
        if (apply) {
          // Compare original values so concurrently edited records are not overwritten.
          const filter = { _id: doc._id, ...Object.fromEntries(Object.keys(updates).map(key => [key, doc[key]])) };
          const result = await collection.updateOne(filter, { $set: updates });
          if (!result.matchedCount) throw new Error(`${name}: 同時更新を検出しました。再実行してください。`);
        }
      }
      console.log(`${name}: 確認 ${scanned}件、型変換${apply ? '済み' : '対象'} ${changed}件、無効値→null ${missing}項目`);
    }
    console.log(apply ? '栄養値の型統一が完了しました。' : '確認のみです。適用には --apply を指定してください。');
  } finally { await mongoose.disconnect(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { console.error('栄養値の型統一に失敗しました。DB接続設定とデータを確認してください。'); process.exitCode = 1; });
}
