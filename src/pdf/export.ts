import fontkit from '@pdf-lib/fontkit';
import { BlendMode, LineCapStyle, PDFDocument, PDFName, PDFString, rgb, type PDFFont, type PDFImage, type PDFPage } from 'pdf-lib';
import type { LinkObject, Page, TextObject } from '../core/model';
import { boxFill, boxFrame, boxText } from '../render/box';
import { HL_ALPHA, highlightPath, penPath } from '../render/ink';
import { paperSpec } from '../render/paper';
import { LINE_HEIGHT, TEXT_PAD, UNDERLINE_OFFSET, UNDERLINE_WIDTH, layoutStyledLines } from '../render/text';

export interface ExportEnv {
  loadAsset: (id: string) => Promise<{ data: Uint8Array; mime: string }>;
  loadFont: () => Promise<Uint8Array>;
  /** 벡터로 옮길 수 없는 PDF 페이지/글자를 위한 래스터 대체(브라우저에서 제공) */
  rasterPdfPage?: (page: Page) => Promise<Uint8Array>;
  rasterText?: (o: TextObject, center?: boolean) => Promise<Uint8Array>;
}
export interface ExportResult { bytes: Uint8Array; warnings: string[] }

const color = (hex: string) => {
  const n = parseInt(hex.slice(1), 16);
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
};

export async function exportPdf(pages: Page[], env: ExportEnv, onProgress: (done: number, total: number) => void = () => {}): Promise<ExportResult> {
  const out = await PDFDocument.create();
  out.registerFontkit(fontkit);
  const warnings: string[] = [];
  const images = new Map<string, PDFImage>();

  // 원본 PDF는 자산별로 한 번에 복사해 글꼴·이미지 중복을 막는다
  const copied = new Map<Page, PDFPage>();
  const groups = new Map<string, Page[]>();
  for (const p of pages) if (p.pdf) groups.set(p.pdf.assetId, [...(groups.get(p.pdf.assetId) ?? []), p]);
  for (const [assetId, group] of groups) {
    try {
      const src = await PDFDocument.load((await env.loadAsset(assetId)).data, { updateMetadata: false });
      const direct = group.filter((p) => {
        const sp = src.getPage(p.pdf!.pageIndex);
        const box = sp.getCropBox();
        // 회전·크롭 원점 이동 없이 크기가 같은 페이지만 그대로 복사
        return sp.getRotation().angle % 360 === 0 && Math.abs(box.x) < 0.01 && Math.abs(box.y) < 0.01 && Math.abs(box.width - p.width) < 0.5 && Math.abs(box.height - p.height) < 0.5;
      });
      const list = await out.copyPages(src, direct.map((p) => p.pdf!.pageIndex));
      direct.forEach((p, i) => copied.set(p, list[i]));
    } catch { /* 아래에서 래스터 대체 */ }
  }

  let font: PDFFont | undefined;
  let glyphs = new Set<number>();
  const ensureFont = async () => {
    if (!font) {
      // 부분 포함(subset)은 CJK 글꼴에서 글자가 빠지는 사례가 있어 전체 글꼴을 포함한다
      // calt는 한글 사이 공백을 대체 글리프로 바꿔 PDF 텍스트 추출이 깨지므로 끈다(화면 글꼴도 동일 설정)
      font = await out.embedFont(await env.loadFont(), { subset: false, features: { calt: false, liga: false } });
      glyphs = new Set(font.getCharacterSet());
    }
    return font;
  };
  const drawable = (c: string) => glyphs.has(c.codePointAt(0)!);
  const embedImage = async (id: string) => {
    let img = images.get(id);
    if (!img) {
      const a = await env.loadAsset(id);
      img = a.mime === 'image/png' ? await out.embedPng(a.data) : await out.embedJpg(a.data);
      images.set(id, img);
    }
    return img;
  };

  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    const H = p.height;
    const base = copied.get(p);
    let page: PDFPage;
    if (base) {
      page = out.addPage(base);
    } else {
      page = out.addPage([p.width, p.height]);
      if (p.pdf) {
        if (!env.rasterPdfPage) throw new Error(`${i + 1}번째 페이지의 PDF 배경을 변환할 수 없습니다.`);
        page.drawImage(await out.embedPng(await env.rasterPdfPage(p)), { x: 0, y: 0, width: p.width, height: H });
        warnings.push(`${i + 1}번째 페이지: 원본 PDF 배경을 이미지로 변환했습니다.`);
      } else {
        const spec = paperSpec(p.paper, p.width, p.height);
        page.drawRectangle({ x: 0, y: 0, width: p.width, height: H, color: color(spec.fill) });
        for (const r of spec.rects) page.drawRectangle({ x: r.x, y: H - r.y - r.h, width: r.w, height: r.h, color: color(r.color) });
        for (const l of spec.lines) page.drawLine({ start: { x: l.x1, y: H - l.y1 }, end: { x: l.x2, y: H - l.y2 }, thickness: l.width, color: color(l.color) });
        if (spec.dots.length) {
          const r = spec.dotRadius;
          const path = spec.dots.map((d) => `M${d.x - r} ${d.y}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0Z`).join('');
          page.drawSvgPath(path, { x: 0, y: H, color: color(spec.dotColor), borderWidth: 0 });
        }
      }
    }

    for (const o of p.objects) {
      if (o.type === 'image') {
        page.drawImage(await embedImage(o.assetId), { x: o.x, y: H - o.y - o.h, width: o.w, height: o.h });
      } else if (o.type === 'box') {
        const b = boxFrame(o), fill = boxFill(o);
        if (fill) page.drawRectangle({ x: o.x, y: H - o.y - o.h, width: o.w, height: o.h, color: color(fill) });
        page.drawRectangle({ x: b.x, y: H - b.y - b.h, width: b.w, height: b.h, borderColor: color(o.color), borderWidth: b.line });
        if (o.text) {
          const f = await ensureFont();
          const safe = (t: string) => [...t].map((c) => (drawable(c) ? c : '?')).join('');
          await drawText(page, boxText(o, (size) => (t) => f.widthOfTextAtSize(safe(t), size)), H, i, true);
        }
      } else if (o.type === 'text') await drawText(page, o, H, i);
      else await drawLink(page, o, H);
    }
    for (const tool of ['hl', 'pen'] as const) for (const s of p.strokes) {
      if (s.tool !== tool) continue;
      if (tool === 'hl') {
        page.drawSvgPath(highlightPath(s), { x: 0, y: H, borderColor: color(s.color), borderWidth: s.size, borderOpacity: HL_ALPHA, borderLineCap: LineCapStyle.Round, blendMode: BlendMode.Multiply });
      } else {
        const d = penPath(s);
        if (d) page.drawSvgPath(d, { x: 0, y: H, color: color(s.color), borderWidth: 0 });
      }
    }
    onProgress(i + 1, pages.length);
    if (i % 8 === 7) await new Promise((r) => setTimeout(r));
  }
  return { bytes: await out.save(), warnings };

  async function drawText(page: PDFPage, o: TextObject, H: number, i: number, center = false) {
    const f = await ensureFont();
    const chars = [...o.text.replace(/\t/g, '    ')];
    const missing = chars.some((c) => c !== '\n' && !drawable(c));
    if (missing && env.rasterText) {
      page.drawImage(await out.embedPng(await env.rasterText(o, center)), { x: o.x, y: H - o.y - o.h, width: o.w, height: o.h });
      warnings.push(`${i + 1}번째 페이지: 글꼴에 없는 문자가 있어 텍스트 상자를 이미지로 출력했습니다.`);
      return;
    }
    const safe = chars.map((c) => (c === '\n' || drawable(c) ? c : '?')).join('');
    if (missing) warnings.push(`${i + 1}번째 페이지: 일부 문자를 ?로 대체했습니다.`);
    const { lines } = layoutStyledLines({ ...o, text: safe }, (s) => f.widthOfTextAtSize(s, o.fontSize));
    lines.forEach((spans, n) => {
      // 화면(textBaseline)과 같은 기준선: 줄 상자 중앙에 Noto Sans(ascender 1.16, descender 0.288)를 배치
      const baseline = o.y + TEXT_PAD + n * o.fontSize * LINE_HEIGHT + o.fontSize * ((LINE_HEIGHT - 1.448) / 2 + 1.16);
      let x = center ? o.x + (o.w - f.widthOfTextAtSize(spans.map((sp) => sp.text).join(''), o.fontSize)) / 2 : o.x + TEXT_PAD;
      for (const sp of spans) {
        if (!sp.text) continue;
        page.drawText(sp.text, { x, y: H - baseline, size: o.fontSize, font: f, color: color(o.color) });
        if (sp.bold) page.drawText(sp.text, { x: x + Math.max(0.3, o.fontSize * 0.025), y: H - baseline, size: o.fontSize, font: f, color: color(o.color) });
        const w = f.widthOfTextAtSize(sp.text, o.fontSize);
        if (sp.underline) page.drawRectangle({ x, y: H - baseline - o.fontSize * (UNDERLINE_OFFSET + UNDERLINE_WIDTH), width: w, height: o.fontSize * UNDERLINE_WIDTH, color: color(o.color) });
        x += w;
      }
    });
  }

  async function drawLink(page: PDFPage, o: LinkObject, H: number) {
    const f = await ensureFont();
    page.drawRectangle({ x: o.x, y: H - o.y - o.h, width: o.w, height: o.h, borderColor: color('#1f5fbf'), borderWidth: 0.8 });
    const size = Math.min(14, o.h * 0.5);
    const label = [...o.label].filter(drawable).join('');
    page.drawText(label, { x: o.x + 6, y: H - o.y - o.h / 2 - size * 0.35, size, font: f, color: color('#1f5fbf') });
    if (o.url) addUri(page, o, H, o.url);
  }
}

function addUri(page: PDFPage, o: LinkObject, H: number, url: string) {
  const ctx = page.doc.context;
  const annot = ctx.register(ctx.obj({
    Type: 'Annot', Subtype: 'Link', Rect: [o.x, H - o.y - o.h, o.x + o.w, H - o.y], Border: [0, 0, 0],
    A: { Type: 'Action', S: 'URI', URI: PDFString.of(url) },
  }));
  const annots = page.node.Annots();
  if (annots) annots.push(annot); else page.node.set(PDFName.of('Annots'), ctx.obj([annot]));
}
