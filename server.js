const fs = require('node:fs');
const path = require('node:path');
const bodyParser = require('body-parser');
const express = require('express');
const http = require('http');
const minimist = require('minimist');
const KeyvModule = require('keyv');
const KeyvSqliteModule = require('@keyv/sqlite');
const WebSocket = require('ws');

const Keyv = KeyvModule.default ?? KeyvModule;
const KeyvSqlite = KeyvSqliteModule.default ?? KeyvSqliteModule;

const argv = minimist(process.argv.slice(2));

const parsePositiveInt = (value, fallback) => {
  const parsed = Number.parseInt(value, 10);
  return parsed > 0 ? parsed : fallback;
};

const argPort = parsePositiveInt(argv.p, 8075);
const argTtl = parsePositiveInt(argv.t, 86400);
const argDir = typeof argv.d === 'string' ? argv.d : '';

const MAX_KEY_LENGTH = 100;
const MAX_PAYLOAD_BYTES = 1024 * 1024;
const CACHE_TIMEOUT = 5000;
const CACHE_CLEAR_INTERVAL = 60 * 1000;
const WAL_AUTO_CHECKPOINT = 100;
const WAL_CHECKPOINT_INTERVAL = 5 * 1000;
const WS_HEARTBEAT_INTERVAL = 30 * 1000;
const RESERVED_KEYS = new Set(Object.getOwnPropertyNames(Object.prototype));
const ALLOWED_HOST = (process.env.ALLOWED_HOST || '').trim().toLowerCase();

const ttlMs = argTtl * 1000;
const dataDir = argDir ? path.resolve(argDir) : __dirname;
const dataFile = path.join(dataDir, 'cache.db');
fs.mkdirSync(dataDir, { recursive: true });

const store = new KeyvSqlite({
  uri: `sqlite://${dataFile}`,
  table: 'cache',
  busyTimeout: CACHE_TIMEOUT,
  wal: true,
  clearExpiredInterval: CACHE_CLEAR_INTERVAL,
});
const cache = new Keyv({ store, ttl: ttlMs });
cache.on('error', (error) => {
  console.error(`Cache error: ${error.message}`);
});

const keyClients = new Map();

// Helpers
const isValidKey = (key) => typeof key === 'string'
  && key.length > 0
  && key.length <= MAX_KEY_LENGTH
  && !RESERVED_KEYS.has(key);
const isAllowedHost = (value) => {
  if (!ALLOWED_HOST) return true;
  if (!value) return false;
  const host = String(value)
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .split('/')[0]
    .replace(/^\[([^\]]+)\]/, '$1')
    .split(':')[0]
    .toLowerCase();
  return host === ALLOWED_HOST || host.endsWith(`.${ALLOWED_HOST}`);
};
const clientAdd = (key, client) => {
  if (!keyClients.has(key)) keyClients.set(key, new Set());
  keyClients.get(key).add(client);
};
const clientDelete = (client) => {
  for (const [key, clients] of keyClients) {
    const found = clients.delete(client);
    if (found && clients.size === 0) {
      keyClients.delete(key);
    }
  }
};
const get = async (key) => {
  const data = await cache.get(key);
  if (data !== undefined) {
    cache.set(key, data, ttlMs).catch((error) => console.error(`TTL refresh error: ${error.message}`));
  }
  return data;
};
const setAndPublish = async (key, data, self = null) => {
  await cache.set(key, data);
  const dataJson = JSON.stringify(data);
  (keyClients.get(key) || []).forEach((client) => {
    if (client !== self && client.readyState === WebSocket.OPEN) {
      client.send(dataJson);
    }
  });
};

// HTTP handlers
const app = express();
const server = http.createServer(app);
app.use((req, res, next) => {
  if (!isAllowedHost(req.headers.host)) return res.status(403).end();
  return next();
});
app.use(bodyParser.json({ limit: MAX_PAYLOAD_BYTES }));
app.post('/cache/:key', async (req, res) => {
  if (req.body === undefined) return res.status(400).end();
  if (!isValidKey(req.params.key)) return res.status(400).end();
  try {
    await setAndPublish(req.params.key, req.body);
  } catch (error) {
    console.error(`Publish error: ${error.message}`);
    return res.status(500).end();
  }
  return res.status(204).end();
});
app.get('/cache/:key', async (req, res) => {
  if (!isValidKey(req.params.key)) return res.status(400).end();
  try {
    const data = await get(req.params.key);
    return res.json(data === undefined ? null : data);
  } catch (error) {
    console.error(`Read error: ${error.message}`);
    return res.status(500).end();
  }
});

// WebSocket handlers
const wss = new WebSocket.Server({
  server,
  maxPayload: MAX_PAYLOAD_BYTES,
  // Browsers advertise permessage-deflate automatically; the server must
  // accept it. Threshold skips tiny messages where deflate costs more than it
  // saves. Context takeover is disabled to keep per-connection memory bounded.
  perMessageDeflate: {
    threshold: 1024,
    zlibDeflateOptions: { level: 6 },
    zlibInflateOptions: { chunkSize: 10 * 1024 },
    clientNoContextTakeover: true,
    serverNoContextTakeover: true,
    concurrencyLimit: 10,
  },
  verifyClient: (info, done) => {
    if (!isAllowedHost(info.req.headers.host) || !isAllowedHost(info.origin)) {
      return done(false, 403, 'Forbidden');
    }
    return done(true);
  },
});
wss.on('connection', (ws) => {
  console.log('Client connected');
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });
  ws.on('error', (error) => {
    console.warn(`WebSocket client error: ${error.code || 'unknown'}`);
  });
  // Serialize handling so messages are applied in arrival order.
  let queue = Promise.resolve();
  ws.on('message', (message) => {
    queue = queue.then(async () => {
      let parsed;
      try {
        parsed = JSON.parse(message);
      } catch { }
      if (!parsed || !isValidKey(parsed.key)) return;

      switch (parsed.action) {
        case 'pub':
          if (parsed.data === undefined) return;
          await setAndPublish(parsed.key, parsed.data, ws);
          break;
        case 'sub': {
          clientAdd(parsed.key, ws);
          const data = await get(parsed.key);
          if (data !== undefined) {
            ws.send(JSON.stringify(data));
          }
          break;
        }
      }
    }).catch((error) => {
      console.error(`WebSocket message error: ${error.message}`);
    });
  });
  ws.on('close', () => {
    console.log('Client disconnected');
    clientDelete(ws);
  });
});

// Drop dead clients using heartbeats
setInterval(() => {
  wss.clients.forEach((client) => {
    if (!client.isAlive) return client.terminate();
    client.isAlive = false;
    return client.ping();
  });
}, WS_HEARTBEAT_INTERVAL).unref();

// Start server
const start = async () => {
  try {
    await store.query('PRAGMA synchronous = NORMAL');
    await store.query(`PRAGMA wal_autocheckpoint = ${WAL_AUTO_CHECKPOINT}`);
  } catch (error) {
    console.error(`Cache setup error: ${error.message}`);
  }
  server.listen(argPort, () => {
    console.log(`Server is running on port ${argPort} with TTL ${argTtl} and data in ${dataFile}`);
  });
  setInterval(() => {
    store.query('PRAGMA wal_checkpoint(PASSIVE)')
      .catch((error) => console.error(`Checkpoint error: ${error.message}`));
  }, WAL_CHECKPOINT_INTERVAL).unref();
};
start();
