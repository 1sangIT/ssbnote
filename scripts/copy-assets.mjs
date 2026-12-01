// PDF.js 보조 자산과 한글 글꼴을 public/에 복사한다 (CDN 의존 없음).
import { cpSync, mkdirSync } from 'node:fs';
mkdirSync('public/pdfjs', { recursive: true });
for (const d of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) cpSync(`node_modules/pdfjs-dist/${d}`, `public/pdfjs/${d}`, { recursive: true });
mkdirSync('public/fonts', { recursive: true });
cpSync('node_modules/@expo-google-fonts/noto-sans-kr/400Regular/NotoSansKR_400Regular.ttf', 'public/fonts/NotoSansKR-Regular.ttf');
