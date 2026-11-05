import test from 'node:test';
import assert from 'node:assert/strict';
import { menuProgress } from '../utils/menuProgress.js';
import { resolveMenuModel, requestStructuredAI } from '../utils/aiMenuPlanner.js';

function harness(stream = true) {
  const events = new Map(), chunks = [], headers = {};
  let heartbeat, stopped = false, ended = false;
  const res = {
    statusCode: 200, status(code) { this.statusCode = code; return this; },
    setHeader(key, value) { headers[key] = value; }, on(name, callback) { events.set(name, callback); },
    flushHeaders() { this.flushed = true; }, write(chunk) { chunks.push(JSON.parse(chunk)); },
    end() { ended = true; }, json(data) { this.data = data; }
  };
  const progress = menuProgress({ body: { progressStream: stream } }, res, {
    schedule(callback, interval) { assert.equal(interval, 10000); heartbeat = callback; return 1; },
    unschedule() { stopped = true; }
  });
  return { progress, res, chunks, headers, events, tick: () => heartbeat(), get stopped() { return stopped; }, get ended() { return ended; } };
}
test('preview immediately starts its response and sends heartbeats while AI work is pending', () => {
  const h = harness(); h.progress.start();
  assert.equal(h.res.flushed, true); assert.match(h.headers['Content-Type'], /application\/x-ndjson/);
  assert.deepEqual(h.chunks, [{ type: 'progress' }]);
  // Simulate 40 seconds of work without keeping a real test connection waiting.
  for (let i = 0; i < 4; i++) h.tick();
  assert.equal(h.chunks.length, 5); assert.equal(h.ended, false);
  h.progress.result({ success: true, token: 'draft' });
  assert.deepEqual(h.chunks.at(-1), { type: 'result', data: { success: true, token: 'draft' } });
  assert.equal(h.ended, true); assert.equal(h.stopped, true);
  h.events.get('close')(); assert.equal(h.progress.signal.aborted, false);
});
test('a post-header error is sent as an error event and cleans up the heartbeat', () => {
  const h = harness(); h.progress.start(); h.progress.error(new Error('モデル設定を確認してください。'));
  assert.equal(h.chunks.at(-1).type, 'error'); assert.match(h.chunks.at(-1).error, /モデル設定/);
  assert.equal(h.ended, true); assert.equal(h.stopped, true);
});
test('a disconnected browser aborts further AI calls and never writes a result to the closed response', () => {
  const h = harness(); h.progress.start(); h.events.get('close')();
  assert.equal(h.progress.signal.aborted, true); assert.equal(h.stopped, true);
  h.progress.result({ success: true }); h.progress.error(new Error('接続中断'));
  assert.equal(h.chunks.length, 1);
});
test('legacy JSON preview clients and pre-stream validation errors keep HTTP status codes', () => {
  const h = harness(false); h.progress.start(); h.progress.result({ success: true });
  assert.deepEqual(h.res.data, { success: true }); assert.equal(h.chunks.length, 0);
  const bad = harness(); bad.progress.error(Object.assign(new Error('権限なし'), { status: 403 }));
  assert.equal(bad.res.statusCode, 403); assert.equal(bad.res.data.error, '権限なし');
});
test('model configuration supports OPENAI_MODEL alias, trims whitespace and prioritizes OPENAI_MENU_MODEL', () => {
  assert.equal(resolveMenuModel({}), 'gpt-4.1-mini');
  assert.equal(resolveMenuModel({ OPENAI_MODEL: ' gpt-4o ' }), 'gpt-4o');
  assert.equal(resolveMenuModel({ OPENAI_MENU_MODEL: ' ', OPENAI_MODEL: 'gpt-4o' }), 'gpt-4o');
  assert.equal(resolveMenuModel({ OPENAI_MENU_MODEL: 'gpt-4.1-mini', OPENAI_MODEL: 'gpt-4o' }), 'gpt-4.1-mini');
});
test('unknown model errors identify configuration rather than being hidden as connection failures', async () => {
  const before = process.env.OPENAI_API_KEY; process.env.OPENAI_API_KEY = 'test-key';
  try {
    await assert.rejects(requestStructuredAI({}, async () => {
      throw { response: { status: 404, data: { error: { code: 'model_not_found' } } } };
    }), /小文字のモデルID/);
  } finally { if (before === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = before; }
});
