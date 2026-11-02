import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { Writable, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isBackupCollection } from '../utils/commonAdminBackupStorage.js';

const source = fs.readFileSync(new URL('../utils/commonAdminBackupStorage.js', import.meta.url), 'utf8')
  .replace(/^import .*;\n/gm, '').replace(/export /g, '');
function fixture({ failUpload = false } = {}) {
  const files = [{ _id: 1, filename: 'old.zip', content: Buffer.from('old') }];
  const history = [];
  class GridFSBucket {
    openUploadStream(filename) {
      const chunks = [];
      const stream = new Writable({
        write(chunk, encoding, done) { if (failUpload) return done(new Error('upload failed')); chunks.push(chunk); done(); },
        final(done) { files.push({ _id: 2, filename, content: Buffer.concat(chunks) }); done(); }
      });
      stream.abort = async () => {};
      return stream;
    }
    find(query) {
      const result = files.filter(file => typeof query.filename === 'string' ? file.filename === query.filename : file.filename !== query.filename.$ne);
      return { toArray: async () => result, limit() { return this; } };
    }
    async delete(id) { files.splice(files.findIndex(file => file._id === id), 1); }
    openDownloadStream(id) { return Readable.from([files.find(file => file._id === id).content]); }
  }
  const context = { fs, pipeline, process: { env: { NODE_ENV: 'production' } },
    mongoose: { mongo: { GridFSBucket }, connection: { db: { collection: () => ({
      insertOne: async entry => history.push(entry),
      find: () => ({ sort: () => ({ toArray: async () => history }) })
    }) } } } };
  vm.runInNewContext(`${source}\nthis.api = { persistBackup, prunePersistentBackups, downloadPersistentBackup, writePersistentBackupLog, readPersistentBackupLog };`, context);
  return { ...context.api, files, history };
}

test('persistent download reproduces archive bytes after the local ZIP is deleted', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-storage-'));
  try {
    const file = path.join(dir, 'new.zip');
    fs.writeFileSync(file, Buffer.from('test archive bytes'));
    const f = fixture();
    await f.persistBackup('new.zip', file);
    assert.equal(f.files.length, 2);
    await f.writePersistentBackupLog({ filename: 'new.zip', status: 'success' });
    await f.prunePersistentBackups('new.zip');
    assert.deepEqual(f.files.map(file => file.filename), ['new.zip']);
    fs.unlinkSync(file);
    const chunks = [];
    const res = new Writable({ write(chunk, encoding, done) { chunks.push(chunk); done(); } });
    res.attachment = filename => assert.equal(filename, 'new.zip');
    await f.downloadPersistentBackup('new.zip', res);
    assert.equal(Buffer.concat(chunks).toString(), 'test archive bytes');
    assert.equal((await f.readPersistentBackupLog())[0].filename, 'new.zip');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('failed persistent upload leaves the prior backup available', async () => {
  const f = fixture({ failUpload: true });
  await assert.rejects(f.persistBackup('new.zip', new URL(import.meta.url)), /upload failed/);
  assert.deepEqual(f.files.map(file => file.filename), ['old.zip']);
});

test('backup storage collections are excluded from application backup data', () => {
  for (const name of ['commonAdminBackups.files', 'commonAdminBackups.chunks', 'commonAdminBackupLog']) assert.equal(isBackupCollection(name), true);
  assert.equal(isBackupCollection('users'), false);
});
