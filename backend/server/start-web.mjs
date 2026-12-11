/* Secure local HTTP server for So Chung (Money-Rust)
 * Usage: node backend/server/start-web.mjs [--no-open] [--port=4173] [--prod] [--no-selftest]
 * Features:
 * - Physical root confinement to ./frontend (blocks path traversal to backend/)
 * - Full HTTP security headers (Content-Security-Policy with frame-ancestors 'none', COOP, Permissions-Policy)
 * - SHA-256 ETag conditional caching (304 Not Modified) for static assets & WASM
 * - Explicit selftest route gating (?selftest=1, disabled completely under --prod / --no-selftest)
 * - Per-IP sliding-window rate limiting & GET /api/health endpoint
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FRONTEND_DIR = path.join(PROJECT_ROOT, 'frontend');
const args = process.argv.slice(2);
const NO_OPEN = args.includes('--no-open');
const PROD_MODE = args.includes('--prod') || args.includes('--no-selftest');
const portArg = args.find(a => a.startsWith('--port='));
const BASE_PORT = portArg ? Number(portArg.split('=')[1]) : 4173;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

const CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self' https://www.gstatic.com https://apis.google.com https://*.firebaseio.com https://*.firebasedatabase.app 'wasm-unsafe-eval'",
  "style-src 'self' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "connect-src 'self' https://*.firebaseio.com wss://*.firebaseio.com https://*.firebasedatabase.app wss://*.firebasedatabase.app https://www.gstatic.com https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://www.googleapis.com",
  "frame-src https://*.firebaseio.com https://*.firebasedatabase.app https://*.firebaseapp.com",
  "img-src 'self' data:",
  "worker-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join('; ');

const BASE_SECURITY_HEADERS = {
  'Content-Security-Policy': CSP_HEADER,
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer'
};

// Sliding-window rate limiter per client IP: max 600 requests per 60s
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQ = 600;
const ipHits = new Map();

function checkRateLimit(req) {
  const ip = (req.socket && req.socket.remoteAddress) || '127.0.0.1';
  const now = Date.now();
  let bucket = ipHits.get(ip);
  if (!bucket) {
    bucket = [];
    ipHits.set(ip, bucket);
  }
  while (bucket.length && now - bucket[0] >= RATE_WINDOW_MS) bucket.shift();
  if (bucket.length >= RATE_MAX_REQ) return false;
  bucket.push(now);
  if (ipHits.size > 512) {
    for (const [k, arr] of ipHits.entries()) {
      if (!arr.length || now - arr[arr.length - 1] >= RATE_WINDOW_MS) ipHits.delete(k);
    }
  }
  return true;
}

const etagCache = new Map();
function computeETag(abs, st) {
  const sig = `${abs}|${st.mtimeMs}|${st.size}`;
  const cached = etagCache.get(abs);
  if (cached && cached.sig === sig) return cached.etag;
  const buf = fs.readFileSync(abs);
  const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
  const etag = `"sha256-${hash}"`;
  etagCache.set(abs, { sig, etag });
  return etag;
}

function getWasmHealth() {
  try {
    const mf = JSON.parse(fs.readFileSync(path.join(FRONTEND_DIR, 'wasm', 'manifest.json'), 'utf8'));
    const exists = fs.existsSync(path.join(FRONTEND_DIR, 'wasm', 'money_core.wasm'));
    return !!(mf && mf.compiled === true && exists);
  } catch (_) {
    return false;
  }
}

function resolveSafePath(reqUrl) {
  let u;
  try {
    u = new URL(reqUrl, 'http://127.0.0.1');
  } catch (_) {
    return { status: 400, abs: null };
  }
  let rawPath = '';
  try {
    rawPath = decodeURIComponent(u.pathname);
  } catch (_) {
    return { status: 400, abs: null };
  }
  if (rawPath === '/api/health') {
    return { status: 200, api: 'health', abs: null };
  }
  const normLower = rawPath.replace(/\\/g, '/').toLowerCase();
  if (normLower === '/__selftest__/selftest.js' || normLower === '/tests/selftest.js') {
    if (PROD_MODE || u.searchParams.get('selftest') !== '1') {
      return { status: 403, abs: null };
    }
    return { status: 200, abs: path.join(PROJECT_ROOT, 'tests', 'selftest.js') };
  }
  if (rawPath === '/') rawPath = '/index.html';
  const abs = path.resolve(FRONTEND_DIR, '.' + rawPath);
  if (abs !== FRONTEND_DIR && !abs.startsWith(FRONTEND_DIR + path.sep)) {
    return { status: 403, abs: null };
  }
  return { status: 200, abs };
}

function openBrowser(url) {
  if (NO_OPEN) return;
  if (process.platform === 'win32') {
    execFile('cmd.exe', ['/c', 'start', '', url], { windowsHide: true }, () => {});
  } else if (process.platform === 'darwin') {
    execFile('open', [url], () => {});
  } else {
    execFile('xdg-open', [url], () => {});
  }
}

const server = http.createServer((req, res) => {
  if (!checkRateLimit(req)) {
    res.writeHead(429, {
      ...BASE_SECURITY_HEADERS,
      'Content-Type': 'text/plain; charset=utf-8',
      'Retry-After': '5',
      'Cache-Control': 'no-store'
    });
    res.end('Too Many Requests');
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, {
      ...BASE_SECURITY_HEADERS,
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    res.end('Method Not Allowed');
    return;
  }
  const resolved = resolveSafePath(req.url || '/');
  if (resolved.api === 'health') {
    const body = Buffer.from(JSON.stringify({
      ok: true,
      service: 'sochung-money-rust',
      wasmCompiled: getWasmHealth(),
      prod: PROD_MODE
    }));
    res.writeHead(200, {
      ...BASE_SECURITY_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store'
    });
    res.end(req.method === 'HEAD' ? undefined : body);
    return;
  }
  if (!resolved.abs || resolved.status !== 200) {
    const code = resolved.status === 400 ? 400 : 403;
    res.writeHead(code, {
      ...BASE_SECURITY_HEADERS,
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    res.end(code === 400 ? 'Bad Request' : 'Forbidden');
    return;
  }
  const abs = resolved.abs;
  fs.stat(abs, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, {
        ...BASE_SECURITY_HEADERS,
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(abs).toLowerCase();
    const etag = computeETag(abs, st);
    const baseName = path.basename(abs).toLowerCase();
    const cacheCtrl = (ext === '.html' || baseName === 'manifest.json')
      ? 'no-cache, must-revalidate'
      : 'public, max-age=3600, must-revalidate';

    const inm = req.headers['if-none-match'];
    if (inm && inm.split(',').map(s => s.trim()).includes(etag)) {
      res.writeHead(304, {
        ...BASE_SECURITY_HEADERS,
        'ETag': etag,
        'Cache-Control': cacheCtrl
      });
      res.end();
      return;
    }

    res.writeHead(200, {
      ...BASE_SECURITY_HEADERS,
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      'ETag': etag,
      'Cache-Control': cacheCtrl
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(abs).pipe(res);
  });
});

function listenWithFallback(port, retriesLeft) {
  server.once('error', (err) => {
    if (err && err.code === 'EADDRINUSE' && retriesLeft > 0) {
      listenWithFallback(port + 1, retriesLeft - 1);
    } else {
      console.error('Khong the khoi dong may chu:', err);
      process.exit(1);
    }
  });
  server.listen(port, '127.0.0.1', () => {
    const addr = server.address();
    const url = `http://127.0.0.1:${addr.port}/`;
    console.log(`==================================================`);
    console.log(` So Chung (Money-Rust) dang chay tai: ${url}`);
    console.log(` Nhan Ctrl + C de tat may chu cuc bo.`);
    console.log(`==================================================`);
    openBrowser(url);
  });
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
  });
}

listenWithFallback(BASE_PORT, 10);
