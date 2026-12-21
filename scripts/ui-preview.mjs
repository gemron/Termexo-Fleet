// Serve only bundled preview assets on loopback. Neither caller opens a desktop profile.
import { createReadStream, existsSync, statSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);

export function loadPlaywright() {
  const candidates = [
    'playwright',
    path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'playwright'),
    '/usr/local/lib/node_modules/playwright',
  ];
  for (const mod of candidates) {
    if (!mod) continue;
    try {
      return require(mod);
    } catch {
      // try next
    }
  }
  throw new Error('Playwright is required for the preview (npm install -g playwright).');
}

export function findBrowserExecutable() {
  const candidates = [
    process.env.FLEET_BROWSER_PATH,
    process.env.PROMO_BROWSER_PATH,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
  ];
  return candidates.find((p) => p && existsSync(p));
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
};

export function startStaticServer(rootDir) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      let clean;
      try {
        clean = decodeURIComponent((req.url || '/').split('?')[0]);
      } catch {
        res.writeHead(400).end();
        return;
      }
      const fp = path.resolve(rootDir, clean === '/' ? 'index.html' : '.' + clean);
      const relative = path.relative(rootDir, fp);
      if (relative.startsWith('..') || path.isAbsolute(relative) || clean.includes('\0')) {
        res.writeHead(404).end();
        return;
      }
      if (!existsSync(fp) || !statSync(fp).isFile()) {
        res.writeHead(404).end();
        return;
      }
      const ext = path.extname(fp).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      createReadStream(fp).on('error', () => res.destroy()).pipe(res);
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}/` });
    });
  });
}
