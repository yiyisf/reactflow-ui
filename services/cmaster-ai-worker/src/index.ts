import { startApp } from './app';
import { loadConfig } from './config';
import type { Log } from './worker';

const log: Log = (level, message, extra) => console[level === 'info' ? 'log' : level](JSON.stringify({ time: new Date().toISOString(), level, message, ...extra }));

try {
    const app = await startApp(loadConfig(process.env), log);
    for (const s of ['SIGTERM', 'SIGINT'] as const) {
        process.once(s, () => {
            log('info', '正在停止，等待手上的任务完成');
            void app.stop().then(() => process.exit(0));
        });
    }
} catch (e) {
    log('error', e instanceof Error ? e.message : String(e));
    process.exit(1);
}
