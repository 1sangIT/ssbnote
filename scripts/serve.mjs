// 이 PC에서만 접속할 수 있는 정적 서버. 빌드 결과(dist)를 제공한다. 외부 의존성 없음.
//   node scripts/serve.mjs [포트]
import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../dist', import.meta.url)));
const port = Number(process.argv[2] || 4173);
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.ttf': 'font/ttf', '.wasm': 'application/wasm',
};

function handle(req, res) {
  let file;
  try {
    const path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    file = join(root, path.endsWith('/') ? path + 'index.html' : path);
    if (!resolve(file).startsWith(root + sep) || !statSync(file).isFile()) throw new Error('not found');
  } catch { res.writeHead(404).end('Not found'); return; }
  res.writeHead(200, { 'Content-Type': TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream', 'Cache-Control': 'no-cache', 'X-Tour-Note': '1' });
  if (req.method === 'HEAD') res.end();
  else createReadStream(file).on('error', () => res.destroy()).pipe(res);
}

// localhost는 IPv4/IPv6 어느 쪽으로도 해석되므로 두 루프백 주소만 연다(외부 접속 불가)
let listening = 0, failed = 0;
for (const host of ['127.0.0.1', '::1']) {
  createServer(handle)
    .on('error', (e) => { console.error(`${host}: ${e.message}`); if (++failed === 2) process.exit(1); })
    .listen(port, host, () => { if (!listening++) console.log(`SSBNOTE: http://localhost:${port}/  (종료: Ctrl+C)`); });
}
