import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import test from 'node:test';
import { EJSON, ObjectId, Long } from 'bson';
import unzipper from 'unzipper';
import AdmZip from 'adm-zip';
import os from 'node:os';
import { isBackupCollection } from '../utils/commonAdminBackupStorage.js';
import { isChounaikaiCollection } from '../utils/chounaikaiCollections.js';

// Evaluate only the restore routine: never start the server or connect to a DB.
const source = await fs.readFile(new URL('../routes/commonAdmin.js', import.meta.url), 'utf8');
const restoreSource = source.slice(source.indexOf('const sessionCollectionNames ='), source.indexOf("app.get('/api/backups'"));
const sessions = ['sessions'];
const fixture = (contents, { failInsert = false, actualZip = false } = {}) => {
	const data = new Map([...sessions.map(name => [name, [{ oldSession: true }]]), ['users', [{ oldUser: true }]]]);
	const writes = [];
	const inserts = [];
	const context = vm.createContext({ path, EJSON, TextDecoder, isBackupCollection, isChounaikaiCollection, withDataOperation: async operation => operation(),
		unzipper: actualZip ? unzipper : { Open: { file: async () => ({ files: Object.entries(contents).map(([name, docs]) => ({
			path: `${name}.json`, buffer: async () => Buffer.from(EJSON.stringify(docs))
		})) }) } },
		mongoose: { connection: { db: { collection: name => ({
			deleteMany: async () => { writes.push(name); data.set(name, []); },
			insertMany: async docs => { if (failInsert) throw new Error('insert failed'); inserts.push([name, docs.length]); data.set(name, [...(data.get(name) || []), ...docs]); }
		}) } } }
	});
	return { data, writes, inserts, restore: vm.runInContext(`${restoreSource}\nrestoreBackup`, context) };
};

test('default restore excludes both session collections and clears destination sessions', async () => {
	const { data, restore } = fixture({ users: [{ restored: true }], ...Object.fromEntries(sessions.map(name => [name, [{ productionSession: true }]])) });
	const result = await restore('unused.zip');
	for (const name of sessions) assert.equal(data.get(name).length, 0);
	assert.equal(data.get('users')[0].restored, true);
	assert.deepEqual(Array.from(result, item => item.collection), ['users']);
});

test('destination sessions are cleared even when absent from ZIP', async () => {
	const { data, restore } = fixture({ users: [] });
	await restore('unused.zip');
	for (const name of sessions) assert.equal(data.get(name).length, 0);
});

test('explicit opt-in restores both session collections', async () => {
	const { data, restore } = fixture(Object.fromEntries(sessions.map(name => [name, [{ productionSession: true }]])));
	await restore('unused.zip', { includeSessions: true });
	for (const name of sessions) assert.equal(data.get(name)[0].productionSession, true);
});

test('invalid backup does not delete existing data or sessions', async () => {
	const { writes, restore } = fixture({ users: { invalid: true } });
	await assert.rejects(restore('unused.zip'), /配列ではありません/);
	assert.deepEqual(writes, []);
});

test('pre-split backup containing chounaikai collections is rejected before any write', async () => {
	for (const collection of ['neighborhood_associations', 'chounaikai_sessions', 'association_memberships']) {
		const { writes, restore } = fixture({ users: [{ restored: true }], [collection]: [] });
		await assert.rejects(restore('unused.zip'), /DB分離前のバックアップ/);
		assert.deepEqual(writes, []);
	}
});

test('shared collection names are not treated as chounaikai-only', () => {
	for (const name of ['users', 'groups', 'finances', 'budgets', 'notifications', 'sessions']) assert.equal(isChounaikaiCollection(name), false);
});

test('restore rejects backup storage collections before deleting any application data', async () => {
	for (const collection of ['commonAdminBackups.files', 'commonAdminBackups.chunks', 'commonAdminBackupLog']) {
		const { writes, restore } = fixture({ users: [], [collection]: [] });
		await assert.rejects(restore('unused.zip'), /保存用コレクション/);
		assert.deepEqual(writes, []);
	}
});

test('session invalidation precedes user replacement even if insertion fails', async () => {
	const { data, writes, restore } = fixture({ users: [{ restored: true }] }, { failInsert: true });
	await assert.rejects(restore('unused.zip'), /insert failed/);
	assert.deepEqual(writes.slice(0, sessions.length), sessions);
	for (const name of sessions) assert.equal(data.get(name).length, 0);
});

for (const entryName of ['../users.json', 'system.users.json', 'users.json/users.json']) {
  test(`unsafe archive entry ${entryName} does not write data`, async () => {
    const name = entryName.slice(0, -5);
    const { writes, restore } = fixture({ [name]: [] });
    await assert.rejects(restore('unused.zip'), /不正なコレクション名/);
    assert.deepEqual(writes, []);
  });
}

test('actual EJSON ZIP restores ObjectId, Date and 64-bit integer types', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'common-admin-test-'));
  try {
    const zip = new AdmZip();
    const doc = { _id: new ObjectId(), createdAt: new Date('2026-10-23T00:00:00Z'), amount: Long.fromString('9223372036854775807') };
    zip.addFile('users.json', Buffer.from(EJSON.stringify([doc], { relaxed: false })));
    zip.addFile('BACKUP_META.json', Buffer.from('{"format":"mongo-ejson-v1"}'));
    const file = path.join(dir, 'backup.zip');
    zip.writeZip(file);
    const { data, restore } = fixture({}, { actualZip: true });
    await restore(file);
    const restored = data.get('users')[0];
    assert.ok(restored._id.equals(doc._id));
    assert.equal(restored.createdAt.toISOString(), doc.createdAt.toISOString());
    assert.ok(Long.isLong(restored.amount));
    assert.equal(restored.amount.toString(), doc.amount.toString());
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('a broken later collection stops the restore before anything is deleted', async () => {
	const { writes, restore } = fixture({ users: [{ restored: true }], groups: { invalid: true } });
	await assert.rejects(restore('unused.zip'), /groups\.json は配列ではありません/);
	assert.deepEqual(writes, []);
});

test('large collections are inserted in batches and progress is reported per collection', async () => {
	const users = Array.from({ length: 2500 }, (_, i) => ({ n: i }));
	const { data, inserts, restore } = fixture({ users, groups: [{ g: 1 }] });
	const progress = [];
	const result = await restore('unused.zip', { onProgress: p => progress.push({ ...p }) });
	assert.deepEqual(JSON.parse(JSON.stringify(result)), [{ collection: 'users', count: 2500 }, { collection: 'groups', count: 1 }]);
	assert.deepEqual(progress.map(p => p.done), [0, 1, 2]);
	assert.equal(progress.at(-1).total, 2);
	assert.deepEqual(inserts.filter(([name]) => name === 'users').map(([, n]) => n), [1000, 1000, 500]);
	assert.equal(data.get('users').length, 2500);
});

// 1 件ずつ取り出す処理が、括弧・引用符・改行・日本語を含む値や、細かく分割されたデータでも正しく区切れること
const chunked = (text, size) => { const bytes = Buffer.from(text); const parts = []; for (let i = 0; i < bytes.length; i += size) parts.push(bytes.subarray(i, i + size)); return parts; };
test('streamed parsing handles tricky strings and chunk boundaries (including split UTF-8)', async () => {
	const docs = [
		{ _id: new ObjectId(), memo: 'カッコ { [ ] } と "引用符" と \\ バックスラッシュ', when: new Date('2026-12-02T00:00:00Z') },
		{ _id: new ObjectId(), memo: '改行\nタブ\t}]', nested: { list: [{ a: '}' }, [1, 2, { b: ']' }]] } },
		{ _id: new ObjectId(), amount: Long.fromString('123456789012345') }
	];
	const text = EJSON.stringify(docs, null, 2, { relaxed: false });
	for (const size of [1, 2, 3, 7, 64]) {
		const { data, restore } = fixture({});
		const context = { files: [{ path: 'users.json', stream: () => chunked(text, size) }] };
		const run = vm.runInContext(`${restoreSource}\nrestoreBackup`, vm.createContext({ path, EJSON, TextDecoder, isBackupCollection, isChounaikaiCollection, withDataOperation: async op => op(),
			unzipper: { Open: { file: async () => context } },
			mongoose: { connection: { db: { collection: name => ({ deleteMany: async () => data.set(name, []), insertMany: async list => data.set(name, [...(data.get(name) || []), ...list]) }) } } } }));
		await run('unused.zip');
		const restored = data.get('users');
		assert.equal(restored.length, 3, `chunk ${size}`);
		assert.equal(restored[0].memo, docs[0].memo);
		assert.equal(restored[0].when.toISOString(), docs[0].when.toISOString());
		assert.equal(restored[1].memo, docs[1].memo);
		assert.equal(restored[1].nested.list[1][2].b, ']');
		assert.ok(Long.isLong(restored[2].amount));
		void restore;
	}
});

test('a truncated collection file is rejected before anything is deleted', async () => {
	const good = EJSON.stringify([{ a: 1 }, { b: 2 }]);
	for (const text of [good.slice(0, -3), good.slice(0, -1), '[{"a":1}] trailing', '[1, 2]']) {
		const writes = [];
		const run = vm.runInContext(`${restoreSource}\nrestoreBackup`, vm.createContext({ path, EJSON, TextDecoder, isBackupCollection, isChounaikaiCollection, withDataOperation: async op => op(),
			unzipper: { Open: { file: async () => ({ files: [{ path: 'users.json', buffer: async () => Buffer.from('[]') }, { path: 'groups.json', buffer: async () => Buffer.from(text) }] }) } },
			mongoose: { connection: { db: { collection: name => ({ deleteMany: async () => writes.push(name), insertMany: async () => writes.push(name) }) } } } }));
		await assert.rejects(run('unused.zip'), /形式が正しくありません|配列ではありません/, text);
		assert.deepEqual(writes, [], text);
	}
});
