// Heroku allows long-lived streaming responses when data is sent regularly.
// Only preview requests opt in; existing JSON clients keep the same protocol.
export function menuProgress(req, res, { heartbeatMs = 10000, schedule = setInterval, unschedule = clearInterval } = {}) {
  const controller = new AbortController();
  let started = false;
  let finished = false;
  let disconnected = false;
  let timer;
  const stop = () => { if (timer !== undefined) { unschedule(timer); timer = undefined; } };
  const onClose = () => {
    stop();
    if (!finished) { disconnected = true; controller.abort(); }
  };
  const write = value => {
    if (!finished && !disconnected) res.write(`${JSON.stringify(value)}\n`);
  };
  const finish = value => {
    if (finished || disconnected) return;
    write(value);
    finished = true;
    stop();
    res.end();
  };
  return {
    signal: controller.signal,
    start() {
      if (req.body?.progressStream !== true || started) return;
      started = true;
      res.status(200);
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-store, no-transform');
      res.setHeader('X-Accel-Buffering', 'no');
      res.on('close', onClose);
      res.flushHeaders();
      write({ type: 'progress' });
      timer = schedule(() => write({ type: 'progress' }), heartbeatMs);
      timer.unref?.();
    },
    result(value) { if (started) finish({ type: 'result', data: value }); else res.json(value); },
    error(error) {
      if (disconnected) return;
      controller.abort();
      const message = error.message || 'AI提案を作成できませんでした。';
      if (started) finish({ type: 'error', error: message });
      else res.status(error.status || 400).json({ error: message });
    },
    stop
  };
}
