import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import { WebSocketServer } from 'ws';
import { config, normalizeJid } from './config.js';
import { logger } from './utils/logger.js';
import { jobQueue } from './utils/queue.js';
import { createJobWorkDir, safeCleanup } from './utils/tempCleanup.js';
import { detectMediaType, executeMediaPipeline } from './media/pipeline.js';
import { whatsappClient } from './bot/client.js';

const SESSION_COOKIE_NAME = 'statushd_session';
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

function sha256(str) {
  return crypto.createHash('sha256').update(String(str)).digest();
}

const SESSION_SECRET = config.dashboardPassword
  ? sha256(`statushd-session-v1:${config.dashboardPassword}`)
  : crypto.randomBytes(32);

function verifyPassword(input) {
  if (!config.dashboardPassword) return true;
  if (typeof input !== 'string') return false;
  return crypto.timingSafeEqual(sha256(input), sha256(config.dashboardPassword));
}

function createSessionToken() {
  const exp = Date.now() + SESSION_TTL_MS;
  const payload = Buffer.from(JSON.stringify({ exp })).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySessionToken(token) {
  if (!config.dashboardPassword) return true;
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return false;
  }
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return Number(parsed.exp) > Date.now();
  } catch {
    return false;
  }
}

function parseCookies(cookieHeader = '') {
  const cookies = {};
  for (const pair of cookieHeader.split(';')) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    if (key) {
      try {
        cookies[key] = decodeURIComponent(val);
      } catch {
        cookies[key] = val;
      }
    }
  }
  return cookies;
}

function extractRequestToken(req) {
  const cookies = parseCookies(req.headers.cookie || '');
  if (cookies[SESSION_COOKIE_NAME]) return cookies[SESSION_COOKIE_NAME];
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return null;
}

function isRequestAuthenticated(req) {
  if (!config.dashboardPassword) return true;
  return verifySessionToken(extractRequestToken(req));
}

function requireAuth(req, res, next) {
  if (isRequestAuthenticated(req)) return next();
  return res.status(401).json({ error: 'Authentication required' });
}

const uploadStorage = multer.diskStorage({
  destination: async (req, file, cb) => {
    try {
      const jobId = crypto.randomUUID().slice(0, 12);
      const workDir = await createJobWorkDir(jobId);
      req._uploadJobId = jobId;
      req._uploadWorkDir = workDir;
      cb(null, workDir);
    } catch (err) {
      cb(err);
    }
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase() || '.bin';
    cb(null, `source${ext}`);
  },
});

const upload = multer({
  storage: uploadStorage,
  limits: {
    fileSize: config.maxUploadBytes,
    files: 1,
  },
  fileFilter: (_req, file, cb) => {
    const mediaType = detectMediaType(file.mimetype, file.originalname);
    if (!mediaType) {
      return cb(new Error('Unsupported file type. Upload MP4, MOV, MKV, JPG, PNG, or WEBP.'));
    }
    cb(null, true);
  },
});

export function createAppServer() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  // Health endpoint for PaaS liveness checks (always unauthenticated)
  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      whatsappConnected: whatsappClient.getPublicState().connected,
      uptime: Math.round(process.uptime()),
    });
  });

  // Auth endpoints
  app.get('/api/auth/status', (req, res) => {
    res.json({
      authRequired: Boolean(config.dashboardPassword),
      authenticated: isRequestAuthenticated(req),
    });
  });

  app.post('/api/auth/login', (req, res) => {
    const { password } = req.body || {};
    if (!verifyPassword(password)) {
      return res.status(401).json({ error: 'Invalid dashboard password' });
    }
    const token = createSessionToken();
    res.setHeader(
      'Set-Cookie',
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
    );
    return res.json({ ok: true });
  });

  app.post('/api/auth/logout', (_req, res) => {
    res.setHeader(
      'Set-Cookie',
      `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`
    );
    return res.json({ ok: true });
  });

  // Protected API routes
  app.get('/api/status', requireAuth, (_req, res) => {
    res.json({
      whatsapp: whatsappClient.getPublicState(),
      jobs: jobQueue.listJobs(),
    });
  });

  app.post('/api/whatsapp/pairing-code', requireAuth, async (req, res) => {
    try {
      const { phoneNumber } = req.body || {};
      const code = await whatsappClient.requestPairingCode(phoneNumber);
      res.json({ code });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/whatsapp/logout', requireAuth, async (_req, res) => {
    try {
      await whatsappClient.logoutAndRelink();
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/jobs', requireAuth, (_req, res) => {
    res.json({ jobs: jobQueue.listJobs() });
  });

  app.post('/api/jobs/upload', requireAuth, (req, res) => {
    upload.single('media')(req, res, async (uploadErr) => {
      const workDir = req._uploadWorkDir;
      const jobId = req._uploadJobId || crypto.randomUUID().slice(0, 12);

      if (uploadErr) {
        await safeCleanup(workDir);
        const status = uploadErr.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
        const msg =
          uploadErr.code === 'LIMIT_FILE_SIZE'
            ? 'File exceeds maximum 300 MB upload limit.'
            : uploadErr.message;
        return res.status(status).json({ error: msg });
      }

      if (!req.file) {
        await safeCleanup(workDir);
        return res.status(400).json({ error: 'No media file received' });
      }

      const inputPath = req.file.path;
      const preset = req.body?.preset === '720p' ? '720p' : '1080p';
      const deliveryMode = ['chat', 'status', 'download'].includes(req.body?.deliveryMode)
        ? req.body.deliveryMode
        : 'chat';
      const caption = typeof req.body?.caption === 'string' ? req.body.caption.slice(0, 1000) : '';
      const targetRaw = typeof req.body?.targetNumber === 'string' ? req.body.targetNumber : '';
      const targetJid = targetRaw.trim()
        ? normalizeJid(targetRaw)
        : (whatsappClient.getSelfJid() || whatsappClient.getDefaultTargetJid());

      const mediaType = detectMediaType(req.file.mimetype, req.file.originalname);
      if (!mediaType) {
        await safeCleanup(workDir);
        return res.status(400).json({ error: 'Unsupported media file type' });
      }

      if (deliveryMode !== 'download' && !whatsappClient.getPublicState().connected) {
        await safeCleanup(workDir);
        return res.status(400).json({
          error: 'WhatsApp is disconnected. Link your device or choose "Download Only" mode.',
        });
      }

      if (deliveryMode === 'chat' && !targetJid) {
        await safeCleanup(workDir);
        return res.status(400).json({
          error: 'No target WhatsApp number found. Enter a target number or connect WhatsApp first.',
        });
      }

      // Enqueue job asynchronously and respond immediately with 202 so proxies don't time out
      const jobPromise = jobQueue.enqueue(
        {
          id: jobId,
          source: 'web',
          fileName: req.file.originalname || path.basename(inputPath),
          mediaType,
          preset,
          deliveryMode,
          caption,
          originalSize: req.file.size,
        },
        (job, report) =>
          executeMediaPipeline({
            job,
            report,
            inputPath,
            workDir,
            mediaType,
            preset,
            deliveryMode,
            caption,
            targetJid,
            keepOutputsForDownload: true,
            deliverPart:
              deliveryMode === 'download'
                ? null
                : async ({ part, caption: partCaption }) => {
                    await whatsappClient.sendMedia({
                      targetJid,
                      filePath: part.path,
                      mediaType,
                      caption: partCaption,
                      deliveryMode,
                    });
                  },
          })
      );

      // Attach a catch handler so unhandled rejections never crash the process
      jobPromise.catch((err) => {
        logger.debug({ err, jobId }, 'Async web job finished with error');
      });

      const currentJob = jobQueue.getJob(jobId);
      return res.status(202).json({
        job: currentJob ? jobQueue.serializeJob(currentJob) : { id: jobId, status: 'queued' },
      });
    });
  });

  app.get('/api/jobs/:jobId/download/:partIndex', requireAuth, async (req, res) => {
    const job = jobQueue.getJob(req.params.jobId);
    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }

    const partIdx = Number.parseInt(req.params.partIndex, 10);
    const part = job.outputs.find((o) => o.index === partIdx);
    if (!part || !part.available || !part.path || (part.expiresAt && part.expiresAt <= Date.now())) {
      return res.status(410).json({ error: 'Download expired or unavailable' });
    }

    try {
      await fs.access(part.path);
    } catch {
      return res.status(404).json({ error: 'Processed file no longer exists on disk' });
    }

    return res.download(part.path, part.fileName);
  });

  // SSE fallback stream for environments where WebSockets may be restricted
  const sseClients = new Set();
  app.get('/api/events', requireAuth, (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const sendEvent = (type, data) => {
      res.write(`data: ${JSON.stringify({ type, data })}\n\n`);
    };

    sendEvent('init', {
      whatsapp: whatsappClient.getPublicState(),
      jobs: jobQueue.listJobs(),
    });

    const client = { sendEvent };
    sseClients.add(client);

    const keepAlive = setInterval(() => {
      res.write(': ping\n\n');
    }, 20000);

    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(client);
    });
  });

  // Return JSON 404 for unknown API endpoints
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found' });
  });

  // Serve static frontend
  app.use(express.static(config.publicDir));
  app.get('/{*splat}', (_req, res) => {
    res.sendFile(path.join(config.publicDir, 'index.html'));
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    const urlPath = (req.url || '').split('?')[0];
    if (urlPath !== '/ws') {
      socket.destroy();
      return;
    }
    if (!isRequestAuthenticated(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.send(
      JSON.stringify({
        type: 'init',
        data: {
          whatsapp: whatsappClient.getPublicState(),
          jobs: jobQueue.listJobs(),
        },
      })
    );
  });

  const wsHeartbeat = setInterval(() => {
    for (const client of wss.clients) {
      if (client.isAlive === false) {
        client.terminate();
        continue;
      }
      client.isAlive = false;
      client.ping();
    }
  }, 25000);
  wsHeartbeat.unref?.();

  const broadcast = (type, data) => {
    const message = JSON.stringify({ type, data });
    for (const client of wss.clients) {
      if (client.readyState === 1) {
        client.send(message);
      }
    }
    for (const sse of sseClients) {
      sse.sendEvent(type, data);
    }
  };

  const onState = (state) => broadcast('whatsapp:state', state);
  const onJobUpdate = (job) => broadcast('job:update', job);

  whatsappClient.on('state', onState);
  jobQueue.on('job:update', onJobUpdate);

  server.on('close', () => {
    clearInterval(wsHeartbeat);
    whatsappClient.off('state', onState);
    jobQueue.off('job:update', onJobUpdate);
  });

  return server;
}
