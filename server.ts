import 'dotenv/config';
import express from 'express';
import http from 'http';
import path from 'path';
import type { Server as SocketIOServer } from 'socket.io';
import { StudioDatabase } from './server/db/database';
import { LoungeManager } from './server/gateway/loungeManager';
import { attachSocketGateway } from './server/gateway/socketGateway';
import { createApiRouter } from './server/routes/apiRouter';

export interface AppServerHandle {
  app: express.Express;
  httpServer: http.Server;
  io: SocketIOServer;
  db: StudioDatabase;
  loungeManager: LoungeManager;
  close: () => Promise<void>;
}

export async function createAppServer(options?: {
  dbPath?: string;
  attachVite?: boolean;
}): Promise<AppServerHandle> {
  const db = new StudioDatabase(options?.dbPath);
  const loungeManager = new LoungeManager(db);

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));

  const httpServer = http.createServer(app);
  let io: SocketIOServer | null = null;
  io = attachSocketGateway(httpServer, db, loungeManager);

  app.use('/api/v1', createApiRouter(db, loungeManager, () => io));
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found.' });
  });

  const shouldAttachVite = options?.attachVite ?? process.env.NODE_ENV !== 'production';

  if (shouldAttachVite) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get(/.*/, (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  return {
    app,
    httpServer,
    io,
    db,
    loungeManager,
    close: async () => {
      await new Promise<void>((resolve) => io?.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      db.close();
    },
  };
}

// Start server when executed directly
const isMainModule =
  process.argv[1] &&
  (process.argv[1].endsWith('server.ts') || process.argv[1].endsWith('server.js'));

if (isMainModule) {
  const port = Number(process.env.PORT || 3000);
  createAppServer()
    .then(({ httpServer }) => {
      httpServer.listen(port, '0.0.0.0', () => {
        console.log(`AI DJ Studio server listening on http://0.0.0.0:${port}`);
      });
    })
    .catch((err) => {
      console.error('Failed to start AI DJ Studio server:', err);
      process.exit(1);
    });
}
