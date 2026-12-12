import { createServer, type IncomingMessage } from 'node:http';
import { Server } from '@colyseus/core';
import { WebSocketTransport } from '@colyseus/ws-transport';
import * as rapier from '@dimforge/rapier2d-compat';
import createClipper from 'clipper2-wasm/dist/es/clipper2z.js';
import { TerrainPolygons } from '../src/terrain-polygons';
import { creatorRoom, markDuelsForRestart, restoreRestartedDuels } from './creator-duel';
import { CreatorRoom } from './duel-room';
import { assertSchema, createPool, schemaErrorDescription } from './db/database';
import { loadMapSources } from './map-sources';
import { createApi } from './api/index';

const [sources, clipper] = await Promise.all([
  loadMapSources(),
  createClipper(),
  rapier.init(),
]);
const pool = createPool();
try {
  await assertSchema(pool);
} catch (error) {
  await pool.end();
  throw Error(`PostgreSQL недоступен или схема не актуальна. ${schemaErrorDescription(error)} Проверьте подключение и выполните npm run db:migrate.`);
}
const api = await createApi(pool).catch(async (error: unknown) => {
  await pool.end();
  throw error;
});
const http = createServer();
const server = new Server({
  transport: new WebSocketTransport({ server: http, maxPayload: 4096, pingInterval: 2000, pingMaxRetries: 2 }),
});
server.onBeforeShutdown(async () => {
  await markDuelsForRestart(pool);
});
server.onShutdown(async () => {
  await api.close();
  await pool.end();
});
server.define(creatorRoom, CreatorRoom, { arenas: sources, polygons: new TerrainPolygons(clipper), pool });
try {
  await server.listen(2567, '0.0.0.0');
  await restoreRestartedDuels(pool);
  // Dispatch each HTTP request once. WebSocket upgrades stay with Colyseus.
  const gameHandlers = http.listeners('request');
  http.removeAllListeners('request');
  http.on('request', (request, response) => {
    if (request.url?.startsWith('/api/')) {
      api.routing(request, response);
      return;
    }
    // The Colyseus router expects a single URL scheme.
    normalizeForwardedProtocol(request);
    for (const handler of gameHandlers) handler.call(http, request, response);
  });
} catch (error) {
  await api.close();
  await pool.end();
  throw error;
}

function normalizeForwardedProtocol(request: IncomingMessage) {
  const forwarded = request.headers['x-forwarded-proto'];
  if (forwarded === undefined) return;
  const value = Array.isArray(forwarded) ? forwarded[0] ?? '' : forwarded;
  const protocol = value.split(',', 1)[0].trim().toLowerCase();
  if (protocol === 'https' || protocol === 'http') {
    request.headers['x-forwarded-proto'] = protocol;
  } else {
    delete request.headers['x-forwarded-proto'];
  }
}
