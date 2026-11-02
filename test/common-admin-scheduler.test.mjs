import test from 'node:test';
import assert from 'node:assert/strict';
import { startDailyBackupScheduler } from '../utils/commonAdminBackupScheduler.js';

function fixture({ log = [], backup } = {}) {
  let time = new Date('2026-11-02T14:59:00Z');
  const schedules = [];
  const failures = [];
  const calls = [];
  const scheduler = startDailyBackupScheduler({
    cron: { schedule(expression, fn, options) { schedules.push({ expression, fn, options }); return { stop() {} }; } },
    listBackups: async () => log,
    createBackup: async trigger => {
      calls.push(trigger);
      if (backup) return backup();
      const result = { filename: 'backup-test.zip', createdAt: time.toISOString(), trigger, status: 'success' };
      log.push(result);
      return result;
    },
    writeBackupLog: async entry => failures.push(entry),
    now: () => time,
    logger: { log() {}, error() {} }
  });
  return { scheduler, schedules, failures, calls, setTime: value => { time = new Date(value); } };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('startup catches up, runs at Tokyo midnight, and duplicate callbacks do not duplicate backups', async () => {
  const f = fixture();
  await settle();
  assert.equal(f.calls.length, 1);
  assert.equal(f.schedules[0].expression, '0 0 * * *');
  assert.equal(f.schedules[0].options.timezone, 'Asia/Tokyo');
  await f.scheduler.check();
  assert.equal(f.calls.length, 1);
  f.setTime('2026-11-02T15:00:00Z');
  await Promise.all(f.schedules.map(task => task.fn()));
  assert.equal(f.calls.length, 2);
});

test('restart keeps persisted daily success; a manual backup does not suppress automatic backup', async () => {
  const success = { status: 'success', trigger: 'automatic', createdAt: '2026-11-01T15:00:00Z' };
  const automatic = fixture({ log: [success] });
  const manual = fixture({ log: [{ ...success, trigger: 'manual' }] });
  await settle();
  assert.equal(automatic.calls.length, 0);
  assert.equal(manual.calls.length, 1);
});

test('failed or busy midnight backup retries after five minutes', async () => {
  for (const status of [409, 500]) {
    let fail = true;
    const f = fixture({ backup: async () => {
      if (fail) throw Object.assign(new Error('temporarily unavailable'), { status });
      return { filename: 'retry.zip', createdAt: '2026-11-02T15:04:00Z' };
    } });
    await settle();
    assert.equal(f.failures.length, status === 409 ? 0 : 1);
    f.setTime('2026-11-02T15:00:00Z');
    await f.scheduler.check();
    assert.equal(f.calls.length, 1);
    fail = false;
    f.setTime('2026-11-02T15:04:00Z');
    await f.scheduler.check();
    assert.equal(f.calls.length, 2);
  }
});
