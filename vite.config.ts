import { defineConfig, type Plugin } from 'vite';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/** 빌드 결과 전체를 미리 캐시하는 Service Worker 생성. 상대 경로만 사용하므로 하위 경로 배포 가능. */
function serviceWorker(): Plugin {
  return {
    name: 'tour-note-sw',
    apply: 'build',
    closeBundle() {
      const out = 'dist';
      const files: string[] = [];
      const walk = (dir: string) => {
        for (const f of readdirSync(dir)) {
          const p = join(dir, f);
          if (statSync(p).isDirectory()) walk(p);
          else files.push(relative(out, p).replace(/\\/g, '/'));
        }
      };
      walk(out);
      const list = files.filter((f) => f !== 'sw.js').sort();
      const hash = createHash('sha256');
      for (const f of list) hash.update(f).update(readFileSync(join(out, f)));
      const tpl = readFileSync('scripts/sw-template.js', 'utf8');
      writeFileSync(
        join(out, 'sw.js'),
        tpl.replace('__VERSION__', hash.digest('hex').slice(0, 12)).replace('__FILES__', JSON.stringify(['./', ...list])),
      );
    },
  };
}

const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { version?: string };
const now = new Date();
const pad = (n: number) => String(n).padStart(2, '0');
const buildTag = `${pad(now.getMonth() + 1)}.${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
const appVersion = `v${pkg.version ?? '1.0.0'} (${buildTag})`;

export default defineConfig({
  base: './',
  define: { __APP_VERSION__: JSON.stringify(appVersion) },
  plugins: [serviceWorker()],
  build: { target: 'es2022', chunkSizeWarningLimit: 2000 },
});
