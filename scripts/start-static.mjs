import fs from 'node:fs';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseStaticServerOptions, STATIC_SERVER_HELP } from './static-server-options.mjs';
import { createCliTranslation } from './cli-locale.mjs';

const t = createCliTranslation();

const host = '127.0.0.1';
let options;
try { options = parseStaticServerOptions(process.argv.slice(2)); }
catch (error) {
  console.error(t('cli.invalidOptions', { error: error.messageKey ? t(error.messageKey, error.messageParams) : error.message }));
  process.exit(1);
}
if (options.help) {
  console.log(STATIC_SERVER_HELP);
  process.exit(0);
}
const { port } = options;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = path.join(root, 'out');
const basePath = (process.env.NEXT_PUBLIC_ARTICLE_BASE_PATH || '').replace(/\/+$/, '');

// Serve one complete build identity until an explicit restart, even if out is rebuilt.
const buildFiles = new Map();
function captureBuild(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) captureBuild(file);
    else if (entry.isFile()) buildFiles.set(file, fs.readFileSync(file));
  }
}

if (!fs.existsSync(path.join(output, 'index.html'))) {
  console.error(t('cli.missingBuild'));
  process.exit(1);
}

captureBuild(output);

function contentType(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  return {
    '.css': 'text/css; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.mp3': 'audio/mpeg',
    '.txt': 'text/x-component; charset=utf-8',
  }[extension] ?? 'application/octet-stream';
}

function inlineScriptHashes(filePath) {
  if (path.extname(filePath).toLowerCase() !== '.html') return [];
  const html = buildFiles.get(filePath)?.toString('utf8') ?? '';
  const hashes = [];
  const pattern = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  for (const match of html.matchAll(pattern)) {
    const attributes = match[1] ?? '';
    const body = match[2] ?? '';
    if (/\bsrc\s*=/.test(attributes) || body.trim() === '') continue;
    const digest = crypto.createHash('sha256').update(body).digest('base64');
    hashes.push(`'sha256-${digest}'`);
  }
  return [...new Set(hashes)];
}

function contentSecurityPolicy(filePath) {
  if (path.basename(filePath) === 'article-package-preview.html') return [
    "default-src 'none'", "script-src 'none'", "style-src 'unsafe-inline' https:", "img-src data: blob: https:", "font-src data: blob: https:",
    "connect-src 'none'", "frame-src 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'self'", "sandbox allow-same-origin",
  ].join('; ');
  if (path.basename(filePath) === 'article-package-sandbox.html') return [
    "default-src 'none'", "script-src 'self' blob:", "style-src 'unsafe-inline'", "img-src data: blob:", "font-src data: blob:",
    "connect-src 'none'", "worker-src 'none'", "frame-src 'self' blob:", "object-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'self'", "sandbox allow-scripts",
  ].join('; ');
  if (path.basename(filePath) === 'article-algorithm-sandbox.html') return [
    "default-src 'none'", "script-src 'self' blob:", "style-src 'unsafe-inline'", "img-src data: blob:", "font-src data: blob:",
    "connect-src 'none'", "worker-src 'none'", "frame-src 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'self'", "sandbox allow-scripts",
  ].join('; ');
  const scriptHashes = inlineScriptHashes(filePath);
  const scriptSource = ["'self'", ...scriptHashes].join(' ');
  return [
    "default-src 'self'",
    "base-uri 'none'",
    "img-src 'self' data: blob:",
    "font-src 'self' data: blob:",
    "worker-src 'self' blob:",
    "style-src 'self' 'unsafe-inline'",
    `script-src ${scriptSource}`,
    "connect-src 'self' blob: https:",
    "object-src 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

let bridge;
const server = http.createServer((request, response) => {
  if (process.env.RAINY_LINK_LIBRARY && !bridge) {
    response.writeHead(503); response.end('Not ready'); return;
  }
  if (bridge && request.url === '/__rainy_link') { void bridge.handle(request, response); return; }
  const requestUrl = new URL(request.url ?? '/', `http://${host}:${port}`);
  if (basePath && requestUrl.pathname !== basePath && !requestUrl.pathname.startsWith(basePath + '/')) {
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); response.end('Not found'); return;
  }
  const requested = decodeURIComponent(requestUrl.pathname.slice(basePath.length) || '/');
  const relative = requested === '/' ? '/index.html' : requested;
  const requestedPath = path.resolve(output, `.${relative}`);
  if (!requestedPath.startsWith(`${output}${path.sep}`) && requestedPath !== output) {
    response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('Forbidden');
    return;
  }
  const filePath = buildFiles.has(requestedPath) ? requestedPath : path.join(requestedPath, 'index.html');
  const bytes = buildFiles.get(filePath);
  if (bytes) {
    response.writeHead(200, {
      'cache-control': 'no-store',
      'content-security-policy': contentSecurityPolicy(filePath),
      'content-type': contentType(filePath),
      'x-content-type-options': 'nosniff',
    });
    if (bridge && path.basename(filePath) === 'index.html') {
      response.end(bytes.toString('utf8').replace('</head>', '<meta name="rainy-link" content="'+bridge.generation+'"></head>'));
    } else response.end(bytes);
    return;
  }
  response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  response.end('Not found');
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(t('cli.portOccupied', { port }));
  } else {
    console.error(error);
  }
  process.exitCode = 1;
});

async function listen() {
  // Claim the port first. A rejected startup must not replace a live session.
  await new Promise((resolve,reject) => {
    server.once('error',reject);
    server.listen(port, host, resolve);
  });
  if (process.env.RAINY_LINK_LIBRARY) {
    const {openBridge} = await import('../tools/node/bridge.mjs');
    bridge = await openBridge(process.env.RAINY_LINK_LIBRARY, 'http://' + host + ':' + port);
  }
  console.log(t('cli.listening', { host, port }));
  if (bridge) {
    // A terminal and its command wrapper can deliver both signals.
    let closing = false;
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => {
      if (closing) return;
      closing = true;
      // Finish outstanding bridge requests before taking the same IPC lease to close.
      await new Promise(resolve => server.close(resolve));
      try { await bridge.close(); }
      catch (error) { console.error(error.code ?? error.message); process.exitCode = 1; }
    });
  }
}
void listen().catch(error => {
  if (server.listening) server.close();
  if (error.code !== 'EADDRINUSE') console.error(error.message);
  process.exitCode = 1;
});
