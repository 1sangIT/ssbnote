import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { getAsset } from '../core/db';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
const asset = (p: string) => new URL(`pdfjs/${p}/`, document.baseURI).href;

export async function openPdf(data: ArrayBuffer): Promise<PDFDocumentProxy> {
  return pdfjs.getDocument({
    data: new Uint8Array(data), cMapUrl: asset('cmaps'), cMapPacked: true,
    standardFontDataUrl: asset('standard_fonts'), wasmUrl: asset('wasm'), iccUrl: asset('iccs'),
  }).promise;
}

const docs = new Map<string, Promise<PDFDocumentProxy>>();
/** 자산별 문서 캐시(최근 2개) */
export function pdfFor(assetId: string): Promise<PDFDocumentProxy> {
  let d = docs.get(assetId);
  if (d) { docs.delete(assetId); docs.set(assetId, d); return d; }
  d = (async () => {
    const a = await getAsset(assetId);
    if (!a) throw new Error('PDF 자산을 찾을 수 없습니다.');
    return openPdf(await a.blob.arrayBuffer());
  })();
  d.catch(() => docs.delete(assetId));
  docs.set(assetId, d);
  if (docs.size > 2) {
    const [oldId, old] = docs.entries().next().value!;
    docs.delete(oldId);
    // 렌더링 중일 수 있으므로 잠시 뒤 해제
    setTimeout(() => old.then((x) => x.loadingTask.destroy()).catch(() => {}), 30000);
  }
  return d;
}

export interface Region { x: number; y: number; w: number; h: number }
const queues: Record<'main' | 'thumb', Promise<unknown>> = { main: Promise.resolve(), thumb: Promise.resolve() };
/**
 * PDF 페이지의 일부를 캔버스에 렌더링. region: 페이지 좌표(pt, 좌상단 원점), scale: 픽셀/pt
 * 본문과 썸네일은 대기열을 나눠 썸네일이 본문 표시를 막지 않게 한다.
 */
export function renderPdfRegion(assetId: string, pageIndex: number, scale: number, region: Region, stale?: () => boolean, lane: 'main' | 'thumb' = 'main'): Promise<HTMLCanvasElement | null> {
  const job = queues[lane].then(async () => {
    if (stale?.()) return null;
    const page = await (await pdfFor(assetId)).getPage(pageIndex + 1);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(region.w * scale));
    canvas.height = Math.max(1, Math.round(region.h * scale));
    const viewport = page.getViewport({ scale, offsetX: -region.x * scale, offsetY: -region.y * scale });
    await page.render({ canvas, viewport }).promise;
    return canvas;
  });
  queues[lane] = job.catch(() => {});
  return job;
}
