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
  const previous = await store.find({ filename: { $ne: filename } }).toArray();
  for (const file of previous) await store.delete(file._id);
}

export async function downloadPersistentBackup(filename, res) {
  const store = bucket();
  const [file] = await store.find({ filename }).limit(1).toArray();
  if (!file) return res.status(404).json({ error: 'バックアップファイルが見つかりません。' });
  res.attachment(filename);
  await pipeline(store.openDownloadStream(file._id), res);
}
