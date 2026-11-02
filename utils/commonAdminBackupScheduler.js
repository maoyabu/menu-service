// Polling also recovers a midnight execution missed during a restart or outage.
export function startDailyBackupScheduler({ cron, createBackup, listBackups, writeBackupLog,
  timezone = 'Asia/Tokyo', now = () => new Date(), logger = console }) {
  const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
  let running = false;
  let retryAt = 0;
  let completedDay;
  const check = async () => {
    if (running || now().getTime() < retryAt) return;
    running = true;
    try {
      const day = formatter.format(now());
      if (completedDay === day) return;
      const log = await listBackups();
      if (log.some(entry => entry.status === 'success' && entry.trigger === 'automatic' && formatter.format(new Date(entry.createdAt)) === day)) {
        completedDay = day;
        return;
      }
      const result = await createBackup('automatic');
      completedDay = formatter.format(new Date(result.createdAt));
      logger.log(`自動バックアップ成功: ${result.filename}`);
    } catch (error) {
      retryAt = now().getTime() + 5 * 60 * 1000;
      // A manual backup or restore at midnight must not lose the day's backup.
      if (error.status === 409) return;
      logger.error('自動バックアップ失敗:', error);
      try { await writeBackupLog({ createdAt: now().toISOString(), trigger: 'automatic', status: 'failed', error: error.message }); }
      catch (logError) { logger.error('バックアップログ保存失敗:', logError); }
    } finally { running = false; }
  };
  const daily = cron.schedule('0 0 * * *', check, { timezone });
  const recovery = cron.schedule('* * * * *', check, { timezone });
  void check();
  logger.log(`自動バックアップ予約: 毎日0:00 (${timezone})、起動時・未実行時は補完`);
  return { check, stop() { daily.stop(); recovery.stop(); } };
}
