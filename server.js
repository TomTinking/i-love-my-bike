'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { URL } = require('node:url');
const { createRegistry, RegistryError } = require('./db');

const PORT = Number(process.env.PORT || 3456);
const DB_PATH = process.env.ILMB_DB_PATH || path.join(__dirname, 'registry.db');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

const STATIC_FILES = new Set([
  '/index.html',
  '/styles.css',
  '/app.js',
  '/manifest.json',
  '/sw.js',
  '/icon.svg'
]);

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        reject(new RegistryError(413, 'BODY_TOO_LARGE', 'Request payload too large.'));
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new RegistryError(400, 'INVALID_JSON', 'Request body must be valid JSON.'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(payload);
}

function createServer(dbPath = DB_PATH) {
  const registry = createRegistry(dbPath);

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;
      const method = req.method || 'GET';
      if (pathname.startsWith('/api/')) {
        console.log(`[API] ${method} ${req.url}`);
      }

      // ---------- API Routes ----------
      if (pathname === '/api/health' && method === 'GET') {
        const snapshot = registry.listRegistry();
        return sendJson(res, 200, { ok: true, backend: 'sqlite', stats: snapshot.stats });
      }

      if (pathname === '/api/users' && method === 'GET') {
        return sendJson(res, 200, { users: registry.listUsers() });
      }

      if (pathname === '/api/users/verify' && method === 'POST') {
        const body = await readJsonBody(req);
        const user = registry.verifyAndCreateUser(body);
        return sendJson(res, 201, { user });
      }

      const handleMatch = pathname.match(/^\/api\/users\/handle\/([^/]+)$/);
      if (handleMatch && method === 'GET') {
        const buyer = registry.lookupUserByHandle(decodeURIComponent(handleMatch[1]));
        return sendJson(res, 200, { buyer });
      }

      if (pathname === '/api/lookup' && method === 'GET') {
        const serial = url.searchParams.get('serial') || '';
        const result = registry.lookupBike(serial);
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/register' && method === 'POST') {
        const body = await readJsonBody(req);
        const asset = registry.registerBike(body);
        return sendJson(res, 201, { asset });
      }

      if (pathname === '/api/verify-owner' && method === 'POST') {
        const body = await readJsonBody(req);
        const { asset } = registry.verifyOwnerAccess(body.serial, body.userId);
        return sendJson(res, 200, { asset });
      }

      if (pathname === '/api/transfer' && method === 'POST') {
        const body = await readJsonBody(req);
        const asset = registry.transferOwnership(
          body.serial,
          body.sellerUserId,
          body.buyerHandle,
          body.note
        );
        return sendJson(res, 200, { asset });
      }

      if (pathname === '/api/theft' && method === 'POST') {
        const body = await readJsonBody(req);
        const asset = registry.toggleStolen(body.serial, body.userId, {
          crimeRef: body.crimeRef,
          stolenLocation: body.stolenLocation
        });
        return sendJson(res, 200, { asset });
      }

      if (pathname === '/api/upgrade-tier' && method === 'POST') {
        const body = await readJsonBody(req);
        const asset = registry.upgradeVerification(body.serial, body.userId, {
          framePhotoRef: body.framePhotoRef,
          receiptRef: body.receiptRef
        });
        return sendJson(res, 200, { asset });
      }

      if (pathname === '/api/probation-bypass' && method === 'POST') {
        const body = await readJsonBody(req);
        const asset = registry.fastForwardProbation(body.serial, body.userId);
        return sendJson(res, 200, { asset });
      }

      if (pathname === '/api/disputes' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = registry.openDispute(body.serial, {
          claimantUserId: body.claimantUserId,
          receiptRef: body.receiptRef,
          photoRef: body.photoRef,
          reason: body.reason
        });
        return sendJson(res, 201, result);
      }

      const resolveMatch = pathname.match(/^\/api\/disputes\/(\d+)\/resolve$/);
      if (resolveMatch && method === 'POST') {
        const body = await readJsonBody(req);
        const asset = registry.resolveDispute(resolveMatch[1], {
          decision: body.decision,
          reviewerNote: body.reviewerNote
        });
        return sendJson(res, 200, { asset });
      }

      if (pathname === '/api/registry' && method === 'GET') {
        return sendJson(res, 200, registry.listRegistry());
      }

      if (pathname === '/api/reset' && method === 'POST') {
        registry.resetDemoData();
        return sendJson(res, 200, { ok: true, ...registry.listRegistry() });
      }

      if (pathname.startsWith('/api/')) {
        return sendJson(res, 404, { error: 'NOT_FOUND', message: 'API endpoint not found.' });
      }

      // ---------- Static PWA Files ----------
      const target = pathname === '/' ? '/index.html' : pathname;
      if (!STATIC_FILES.has(target)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }

      const fullPath = path.join(__dirname, target.slice(1));
      const ext = path.extname(fullPath);
      const content = fs.readFileSync(fullPath);
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300'
      });
      res.end(content);
    } catch (err) {
      if (err instanceof RegistryError) {
        return sendJson(res, err.status, {
          error: err.code,
          message: err.message,
          details: err.details
        });
      }
      console.error('Unhandled server error:', err);
      return sendJson(res, 500, {
        error: 'INTERNAL_ERROR',
        message: 'Unexpected server error.'
      });
    }
  });

  server.on('close', () => {
    try {
      registry.close();
    } catch (_) {}
  });

  return { server, registry };
}

if (require.main === module) {
  const { server } = createServer();
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`I Love My Bike SQLite PWA listening on port ${PORT} (DB: ${DB_PATH})`);
  });
}

module.exports = { createServer };
