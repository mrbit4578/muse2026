// Unified Server & Vercel Serverless Entrypoint for API Muse 2026
const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const { dataDir, hydrate, persistQuietly } = require('./api/lib/account-store');

// Standalone service default; Vercel ignores PORT and serves through its runtime.
const PORT = Number(process.env.PORT) || 3210;

// Public URL of the router for the web UI (empty = same origin).
// Read server-side so the Vercel UI can point at a VPS router without a rebuild.
function routerPublicUrl() {
  return String(process.env.NEXT_PUBLIC_ROUTER_URL || process.env.ROUTER_URL || '')
    .trim()
    .replace(/\/+$/, '');
}

// Load the durable pool at boot so logs show what survived the last restart.
hydrate();

const MIME_TYPES = {
  '.html': 'text/html; charset=UTF-8',
  '.js': 'application/javascript; charset=UTF-8',
  '.css': 'text/css; charset=UTF-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

// Static explicit requires so Vercel NFT (Node File Trace) bundles all routes
const API_ROUTES = {
  '/api': require('./api/index'),
  '/api/': require('./api/index'),
  '/api/auth/login': require('./api/auth/login'),
  '/api/auth/extract-session': require('./api/auth/extract-session'),
  '/api/auth/status': require('./api/auth/status'),
  '/api/auth/keepalive': require('./api/auth/keepalive'),
  '/api/auth/mailtm-otp': require('./api/auth/mailtm-otp'),
  '/api/drama/generate': require('./api/drama/generate'),
  '/api/drama/image': require('./api/drama/image'),
  '/api/accounts': require('./api/accounts'),
  '/api/team/board': require('./api/team-board'),
  '/api/team/board/action': require('./api/team-board-action'),
  '/api/team/unblock': require('./api/team-unblock'),
  '/api/proxy-check': require('./api/proxy-check'),
  '/v1/chat/completions': require('./api/v1/chat/completions'),
  '/v1/images/generations': require('./api/v1/images/generations'),
  '/v1/models': require('./api/v1/models'),
  '/v1/videos': require('./api/v1/videos')
};

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-muse-token, x-account-id');
}

// In-memory static file cache for high-speed delivery
const staticCache = new Map();
function getStaticFile(filePath) {
  if (staticCache.has(filePath)) return staticCache.get(filePath);
  try {
    if (fs.existsSync(filePath)) {
      const buf = fs.readFileSync(filePath);
      staticCache.set(filePath, buf);
      return buf;
    }
  } catch (e) {
    console.warn('Read file error:', e.message);
  }
  return null;
}

// Main Universal Request Handler (Vercel Serverless Function & Standalone HTTP)
async function requestHandler(req, res) {
  try {
    setCors(res);

    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      return res.end();
    }

    const parsedUrl = url.parse(req.url || '/', true);
    const pathname = parsedUrl.pathname || '/';

    // Safely assign query without throwing getter TypeError on Vercel
    try {
      if (!req.query) {
        req.query = parsedUrl.query || {};
      }
    } catch {}

    // Parse body if POST/PUT/PATCH/DELETE and not already parsed
    // (DELETE /api/accounts carries the target id in its body).
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !req.body) {
      try {
        const buffers = [];
        for await (const chunk of req) {
          buffers.push(chunk);
        }
        const rawBody = Buffer.concat(buffers).toString();
        try {
          req.body = rawBody ? JSON.parse(rawBody) : {};
        } catch {
          req.body = rawBody;
        }
      } catch {
        if (req.aborted || req.destroyed || res.writableEnded || res.destroyed) {
          return;
        }
      }
    }

    // Helper response methods for Vercel / Express compatibility
    if (!res.status) {
      res.status = function(code) {
        this.statusCode = code;
        return this;
      };
    }
    if (!res.json) {
      res.json = function(data) {
        this.setHeader('Content-Type', 'application/json');
        this.end(JSON.stringify(data));
      };
    }
    if (!res.send) {
      res.send = function(data) {
        this.end(data);
      };
    }

    // Dynamic config for the web UI: injected before app.js, never hardcoded.
    if (pathname === '/config.js') {
      res.setHeader('Content-Type', 'application/javascript; charset=UTF-8');
      res.setHeader('Cache-Control', 'no-store');
      return res.end(`window.MUSE_ROUTER_URL = ${JSON.stringify(routerPublicUrl())};\n`);
    }
    if (pathname === '/api/config') {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      return res.end(JSON.stringify({ routerUrl: routerPublicUrl() }));
    }

    // 1. Direct API Route Matching
    if (API_ROUTES[pathname]) {
      return await API_ROUTES[pathname](req, res);
    }
    if (pathname.startsWith('/v1/videos/')) {
      return await API_ROUTES['/v1/videos'](req, res);
    }

    // Direct Web App Manifest Route for Android PWA Support
    if (pathname === '/manifest.json') {
      res.setHeader('Content-Type', 'application/manifest+json; charset=UTF-8');
      const manifestPath = path.join(__dirname, 'public', 'manifest.json');
      try {
        if (fs.existsSync(manifestPath)) {
          return res.end(fs.readFileSync(manifestPath));
        }
      } catch {}
      return res.end(JSON.stringify({
        name: "API Muse 2026 - AI Gateway & Drama Studio",
        short_name: "API Muse",
        start_url: "/?source=pwa",
        display: "standalone",
        orientation: "portrait",
        background_color: "#020617",
        theme_color: "#0ea5e9",
        icons: [
          { src: "/icons/icon48.png", sizes: "48x48", type: "image/png" },
          { src: "/icons/icon128.png", sizes: "128x128", type: "image/png" }
        ]
      }));
    }

    // 2. Serve static files from public/ or dist/
    const cleanPath = pathname === '/' ? 'index.html' : pathname.replace(/^\//, '');
    let fileBuf = getStaticFile(path.join(__dirname, 'public', cleanPath)) ||
                  getStaticFile(path.join(__dirname, 'dist', cleanPath));

    if (fileBuf) {
      const ext = path.extname(cleanPath).toLowerCase();
      res.setHeader('Content-Type', MIME_TYPES[ext] || 'application/octet-stream');
      return res.end(fileBuf);
    }

    // 3. Fallback to index.html for SPA client-side routing
    const indexBuf = getStaticFile(path.join(__dirname, 'public', 'index.html')) ||
                     getStaticFile(path.join(__dirname, 'dist', 'index.html'));

    if (indexBuf) {
      res.setHeader('Content-Type', 'text/html; charset=UTF-8');
      return res.end(indexBuf);
    }

    res.statusCode = 404;
    res.end('Not Found');
  } catch (err) {
    console.error('[Serverless Request Handler Error]', err);
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      error: {
        message: err.message,
        type: 'internal_server_error'
      }
    }));
  }
}

// Standalone server entrypoint for the VPS service (and local development).
const server = http.createServer(requestHandler);

// Only listen when running locally / on the VPS, not inside Vercel Serverless.
if (!process.env.VERCEL) {
  server.listen(PORT, () => {
    console.log(`\nAPI Muse 2026 router listening on http://0.0.0.0:${PORT}`);
    console.log(`Web app dashboard:   http://localhost:${PORT}`);
    console.log(`OpenAI base URL:     http://localhost:${PORT}/v1`);
    console.log(`Data directory:      ${dataDir()}`);
    console.log(`Public router URL:   ${routerPublicUrl() || '(same origin)'}\n`);
  });

  // systemd sends SIGTERM on restart/stop: flush the pool, then close cleanly.
  const shutdown = (signal) => {
    console.log(`[server] ${signal} received, persisting ${dataDir()} and shutting down`);
    persistQuietly();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

// Export callable requestHandler for Vercel @vercel/node runtime
module.exports = requestHandler;
