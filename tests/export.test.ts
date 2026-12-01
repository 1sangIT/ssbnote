import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { PDFDocument, StandardFonts, degrees } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { newPage, uid } from '../src/core/model';
import { exportPdf, type ExportEnv } from '../src/pdf/export';

const font = new Uint8Array(readFileSync('node_modules/@expo-google-fonts/noto-sans-kr/400Regular/NotoSansKR_400Regular.ttf'));
const png = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWMTLwAAAABJRU5ErkJggg==', 'base64'));

async function source() {
  const d = await PDFDocument.create();
  const f = await d.embedFont(StandardFonts.Helvetica);
  d.addPage([768, 1024]).drawText('SOURCE-ONE', { x: 50, y: 900, font: f, size: 24 });
  const r = d.addPage([768, 1024]);
  r.setRotation(degrees(90));
  r.drawText('ROTATED', { x: 50, y: 900, font: f, size: 24 });
  return d.save();
}

describe('PDF 출력', () => {
  it('원본 PDF·종이·한글/일문 텍스트·이미지·필기·링크가 혼합 크기로 출력된다', async () => {
    const src = await source();
    let rastered = 0;
    const env: ExportEnv = {
      loadAsset: async (id) => (id === 'pdf' ? { data: src, mime: 'application/pdf' } : { data: png, mime: 'image/png' }),
      loadFont: async () => font,
      rasterPdfPage: async () => { rastered++; return png; },
    };
    const a = { ...newPage('n'), width: 768, height: 1024, pdf: { assetId: 'pdf', pageIndex: 0 } };
    a.strokes = [
      { id: uid(), tool: 'pen', color: '#d92d20', size: 4, pressure: false, points: [100, 100, 0.5, 200, 150, 0.5, 300, 100, 0.5] },
      { id: uid(), tool: 'hl', color: '#ffd60a', size: 16, pressure: false, points: [50, 120, 0.5, 400, 120, 0.5] },
    ];
    a.objects = [
      { id: uid(), type: 'text', x: 100, y: 300, w: 500, h: 60, text: '전시 부스 방문 · 질문 정리\nQuestions — 日本語テキスト', fontSize: 20, color: '#111111' },
      { id: uid(), type: 'image', assetId: 'img', x: 100, y: 500, w: 100, h: 100 },
      { id: uid(), type: 'link', x: 100, y: 700, w: 200, h: 30, label: '공식 사이트', url: 'https://example.com/' },
    ];
    const b = newPage('n', { template: 'legal', color: 'white', size: 'a5', orientation: 'landscape' });
    const c = newPage('n', { template: 'dot', color: 'ivory', size: 'a4', orientation: 'portrait' });
    const rotated = { ...newPage('n'), width: 1024, height: 768, pdf: { assetId: 'pdf', pageIndex: 1 } };
    const result = await exportPdf([a, b, c, rotated], env);
    expect(rastered).toBe(1);
    expect(result.warnings).toHaveLength(1);
    mkdirSync('test-output', { recursive: true });
    writeFileSync('test-output/export-sample.pdf', result.bytes);
    const doc = await getDocument({ data: result.bytes.slice(), standardFontDataUrl: 'node_modules/pdfjs-dist/standard_fonts/' }).promise;
    expect(doc.numPages).toBe(4);
    const text = async (n: number) => (await (await doc.getPage(n)).getTextContent()).items.map((i) => ('str' in i ? i.str : '')).join('');
    const first = await text(1);
    expect(first).toContain('SOURCE-ONE');
    expect(first).toContain('전시 부스 방문');
    expect(first).toContain('日本語テキスト');
    expect((await (await doc.getPage(1)).getAnnotations()).some((x) => x.url === 'https://example.com/')).toBe(true);
    expect((await doc.getPage(2)).view.slice(2).map(Math.round)).toEqual([595, 420]);
    expect((await doc.getPage(3)).view.slice(2).map(Math.round)).toEqual([595, 842]);
    // 텍스트가 객체 위치(좌상단 기준 y=300)에 놓였는지
    const item = (await (await doc.getPage(1)).getTextContent()).items.find((i) => 'str' in i && i.str.startsWith('전시')) as { transform: number[] };
    expect(item.transform[4]).toBeCloseTo(103, 0);
    expect(1024 - item.transform[5]).toBeGreaterThan(303);
    expect(1024 - item.transform[5]).toBeLessThan(303 + 27);
    await doc.loadingTask.destroy();
  }, 30000);
});
