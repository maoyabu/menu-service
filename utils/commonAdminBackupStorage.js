import mongoose from 'mongoose';
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';

export const backupBucketName = 'commonAdminBackups';
export const backupLogCollection = 'commonAdminBackupLog';
export const isBackupCollection = name => name === backupLogCollection || name.startsWith(`${backupBucketName}.`);
export const persistentBackups = () => process.env.NODE_ENV === 'production';
const bucket = () => new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: backupBucketName });

export const readPersistentBackupLog = () => mongoose.connection.db.collection(backupLogCollection)
  .find({}, { projection: { _id: 0 } }).sort({ createdAt: -1 }).toArray();
export const writePersistentBackupLog = entry => mongoose.connection.db.collection(backupLogCollection).insertOne({ ...entry });

export async function persistBackup(filename, filePath) {
  if (!persistentBackups()) return;
  const store = bucket();
  const upload = store.openUploadStream(filename);
  try {
    await pipeline(fs.createReadStream(filePath), upload);
  } catch (error) {
    await upload.abort().catch(() => {});
    throw error;
  }
}

// Call only after the new archive and its success history have been saved.
export async function prunePersistentBackups(filename) {
  if (!persistentBackups()) return;
  const store = bucket();
  const files = await store.find({}).toArray();
  const latest = files.filter(file => file.filename === filename)
    .sort((a, b) => new Date(b.uploadDate || 0) - new Date(a.uploadDate || 0) || String(b._id).localeCompare(String(a._id)))[0];
  if (!latest) throw new Error('最新バックアップが保存先にありません。古いバックアップは削除しません。');
  for (const file of files) if (String(file._id) !== String(latest._id)) await store.delete(file._id);
}

export async function prunePersistentBackupLog(filename) {
  const logs = mongoose.connection.db.collection(backupLogCollection);
  const latest = await logs.findOne({ filename, status: 'success' }, { sort: { createdAt: -1, _id: -1 } });
  if (!latest) throw new Error('最新バックアップの成功履歴がありません。');
  await logs.deleteMany({ _id: { $ne: latest._id } });
}

export async function deletePersistentBackup(filename) {
  const store = bucket();
  for (const file of await store.find({ filename }).toArray()) await store.delete(file._id);
  await mongoose.connection.db.collection(backupLogCollection).deleteMany({ filename });
}

export async function downloadPersistentBackup(filename, res) {
  const store = bucket();
  const [file] = await store.find({ filename }).limit(1).toArray();
  if (!file) return res.status(404).json({ error: 'バックアップファイルが見つかりません。' });
  res.attachment(filename);
  await pipeline(store.openDownloadStream(file._id), res);
}
