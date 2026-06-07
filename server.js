const http = require('http');
const https = require('https');
const { GoogleAuth } = require('google-auth-library');

const PORT = parseInt(process.env.PORT, 10) || 2372;
const SITE_URL = (process.env.SITE_URL || 'https://aipster.com').replace(/\/+$/, '');
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || '';
const MAX_BODY = 5 * 1024 * 1024; // 5 MB — Ghost sends the full post object
const DEDUP_WINDOW_MS = 5 * 60 * 1000;
const INDEXING_API = 'https://indexing.googleapis.com/v3/urlNotifications:publish';

const stats = { notified: 0, errors: 0, deduped: 0 };
const recentCalls = new Map(); // "url|action" -> timestamp

// Prune stale dedup entries every 60s
setInterval(() => {
  const cutoff = Date.now() - DEDUP_WINDOW_MS;
  for (const [key, ts] of recentCalls) {
    if (ts < cutoff) recentCalls.delete(key);
  }
}, 60_000).unref();

const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/indexing'] });

function resolveUrl(raw) {
  if (!raw) return null;
  if (raw.startsWith('http://') || raw.startsWith('https://')) return raw;
  // Relative path — resolve against SITE_URL
  return new URL(raw, SITE_URL).href;
}

function parseQuerySecret(url) {
  const match = url.match(/[?&]secret=([^&]*)/);
  return match ? decodeURIComponent(match[1]) : '';
}

function routePath(url) {
  // Strip query string for route matching
  const qIdx = url.indexOf('?');
  return qIdx >= 0 ? url.substring(0, qIdx) : url;
}

function bufferBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) { reject(new Error('Body too large')); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function extractContentUrl(body) {
  try {
    const data = JSON.parse(body.toString('utf-8'));
    // Ghost sends { post: { current: { url } } } or { page: { current: { url } } }
    const resource = data.post || data.page;
    if (resource && resource.current && resource.current.url) {
      return resolveUrl(resource.current.url);
    }
  } catch { /* not valid JSON */ }
  return null;
}

async function notifyGoogle(url, type) {
  const client = await auth.getClient();
  const token = await client.getAccessToken();

  const payload = JSON.stringify({ url, type });

  return new Promise((resolve, reject) => {
    const parsed = new URL(INDEXING_API);
    const options = {
      hostname: parsed.hostname,
      path: parsed.pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        'Authorization': `Bearer ${token.token || token}`,
      },
    };

    const apiReq = https.request(options, (apiRes) => {
      const chunks = [];
      apiRes.on('data', (c) => chunks.push(c));
      apiRes.on('end', () => {
        const responseBody = Buffer.concat(chunks).toString();
        resolve({ status: apiRes.statusCode, body: responseBody });
      });
    });

    apiReq.on('error', reject);
    apiReq.write(payload);
    apiReq.end();
  });
}

async function handleWebhook(req, res, action) {
  // Auth check
  if (WEBHOOK_SECRET) {
    const provided = parseQuerySecret(req.url);
    if (provided !== WEBHOOK_SECRET) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }
  }

  let body;
  try {
    body = await bufferBody(req);
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Bad request' }));
    return;
  }

  const contentUrl = extractContentUrl(body);
  if (!contentUrl) {
    console.log(`[warning] Could not extract URL from webhook payload. Body: ${body.toString('utf-8').substring(0, 500)}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'skipped', reason: 'no URL found in payload' }));
    return;
  }

  // Dedup check
  const dedupKey = `${contentUrl}|${action}`;
  const now = Date.now();
  const lastSeen = recentCalls.get(dedupKey);
  if (lastSeen && (now - lastSeen) < DEDUP_WINDOW_MS) {
    stats.deduped++;
    console.log(`[dedup] Skipped ${action} for ${contentUrl} (${Math.round((now - lastSeen) / 1000)}s ago)`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'deduped', url: contentUrl }));
    return;
  }
  recentCalls.set(dedupKey, now);

  // Call Google Indexing API
  try {
    const result = await notifyGoogle(contentUrl, action);
    stats.notified++;
    console.log(`[indexed] ${action} ${contentUrl} → HTTP ${result.status}`);
    if (result.status >= 400) {
      stats.errors++;
      console.error(`[error] Google API response: ${result.body}`);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', url: contentUrl, action, googleStatus: result.status }));
  } catch (err) {
    stats.errors++;
    console.error(`[error] Failed to notify Google for ${contentUrl}: ${err.message}`);
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'error', url: contentUrl, error: err.message }));
  }
}

const server = http.createServer(async (req, res) => {
  const path = routePath(req.url);

  if (req.method === 'GET' && path === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', stats }));
    return;
  }

  if (req.method === 'POST' && path === '/webhook/updated') {
    await handleWebhook(req, res, 'URL_UPDATED');
    return;
  }

  if (req.method === 'POST' && path === '/webhook/deleted') {
    await handleWebhook(req, res, 'URL_DELETED');
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

if (!WEBHOOK_SECRET) {
  console.warn('[warning] WEBHOOK_SECRET not set — webhook endpoints are unauthenticated');
}

server.listen(PORT, () => {
  console.log(`[ghost-google-indexing] Listening on port ${PORT}, site URL: ${SITE_URL}`);
});
