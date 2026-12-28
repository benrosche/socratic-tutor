import { createApp } from './app.js';
import { closePool } from './db.js';
import { portalFromEnv } from './portal/config.js';

const PORT = Number(process.env.PORT ?? 3000);

const portal = portalFromEnv();
const httpServer = createApp(portal).listen(PORT, () => {
    console.log(`[tutor] listening on :${PORT}`);
    portal.checker?.start();
    portal.feedback?.start();
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
        console.log(`[tutor] ${signal} received, shutting down`);
        httpServer.close(() => {
            void closePool().then(() => process.exit(0));
        });
    });
}
