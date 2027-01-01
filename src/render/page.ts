import { getAsset } from '../core/db';
import type { BoxObject, Page, PageObject, TextObject } from '../core/model';
import { renderPdfRegion } from '../pdf/pdfjs';
import { boxFill, boxFrame, boxText } from './box';
import { drawStrokes } from './ink';
import { drawPaper } from './paper';
import { FONT_FAMILY, LINE_HEIGHT, TEXT_PAD, UNDERLINE_OFFSET, UNDERLINE_WIDTH, layoutStyledLines } from './text';

export function drawTextObject(ctx: CanvasRenderingContext2D, o: TextObject, center = false): void {
  ctx.save();
  ctx.fillStyle = o.color;
  ctx.textBaseline = 'alphabetic';
  layoutStyledLines(o).lines.forEach((spans, n) => {
    const font = (bold: boolean) => `${bold ? '700 ' : ''}${o.fontSize}px ${FONT_FAMILY}, sans-serif`;
    let x = o.x + TEXT_PAD;
    if (center) x = o.x + (o.w - spans.reduce((w, sp) => { ctx.font = font(sp.bold); return w + ctx.measureText(sp.text).width; }, 0)) / 2;
    const y = o.y + TEXT_PAD + n * o.fontSize * LINE_HEIGHT + o.fontSize * ((LINE_HEIGHT - 1.448) / 2 + 1.16);
    for (const sp of spans) {
      ctx.font = font(sp.bold);
      ctx.fillText(sp.text, x, y);
      if (sp.bold) ctx.fillText(sp.text, x + Math.max(0.3, o.fontSize * 0.025), y);
      const w = ctx.measureText(sp.text).width;
      if (sp.underline) ctx.fillRect(x, y + o.fontSize * UNDERLINE_OFFSET, w, o.fontSize * UNDERLINE_WIDTH);
      x += w;
    }
  });
  ctx.restore();
}

export function drawBoxObject(ctx: CanvasRenderingContext2D, o: BoxObject): void {
  const f = boxFrame(o), fill = boxFill(o);
  ctx.save();
  ctx.setLineDash([]);
  if (fill) { ctx.fillStyle = fill; ctx.fillRect(o.x, o.y, o.w, o.h); }
  ctx.lineJoin = 'miter';
  ctx.strokeStyle = o.color;
  ctx.lineWidth = f.line;
  ctx.strokeRect(f.x, f.y, f.w, f.h);
  ctx.restore();
  if (o.text) drawTextObject(ctx, boxText(o), true);
}

async function drawObject(ctx: CanvasRenderingContext2D, o: PageObject) {
  if (o.type === 'text') drawTextObject(ctx, o);
  else if (o.type === 'box') drawBoxObject(ctx, o);
  else if (o.type === 'image') {
    const a = await getAsset(o.assetId);
    if (!a) return;
    const bmp = await createImageBitmap(a.blob);
    ctx.drawImage(bmp, o.x, o.y, o.w, o.h);
    bmp.close();
  } else {
    ctx.save();
    ctx.strokeStyle = ctx.fillStyle = '#1f5fbf';
    ctx.lineWidth = 0.8;
    ctx.strokeRect(o.x, o.y, o.w, o.h);
    ctx.font = `${Math.min(14, o.h * 0.5)}px ${FONT_FAMILY}, sans-serif`;
    ctx.textBaseline = 'middle';
    ctx.fillText(o.label, o.x + 6, o.y + o.h / 2, o.w - 12);
    ctx.restore();
  }
}

/** 썸네일·미리보기·출력 대체용 페이지 전체 렌더링 */
export async function renderPage(page: Page, scale: number, lane: 'main' | 'thumb' = 'thumb'): Promise<HTMLCanvasElement> {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(page.width * scale));
  canvas.height = Math.max(1, Math.round(page.height * scale));
  const ctx = canvas.getContext('2d')!;
  ctx.scale(scale, scale);
  drawPaper(ctx, page.paper, page.width, page.height);
  if (page.pdf) {
    const bg = await renderPdfRegion(page.pdf.assetId, page.pdf.pageIndex, scale, { x: 0, y: 0, w: page.width, h: page.height }, undefined, lane);
    if (bg) { ctx.drawImage(bg, 0, 0, page.width, page.height); bg.width = bg.height = 0; }
  }
  for (const o of page.objects) await drawObject(ctx, o);
  drawStrokes(ctx, page.strokes);
  return canvas;
}

export const canvasBlob = (c: HTMLCanvasElement, type = 'image/png', quality?: number) =>
  new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('이미지 변환 실패 (메모리 부족 가능)'))), type, quality));
