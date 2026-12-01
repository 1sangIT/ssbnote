import type { PDFDocumentProxy } from 'pdfjs-dist';
import { getNotebook, saveNotebookWithPages } from '../core/db';
import { newNotebook, newPage, uid, type Asset, type Notebook, type Page } from '../core/model';
import { openPdf } from './pdfjs';

/** 글꼴 매핑이 깨져 생기는 제어문자를 공백으로 */
export const cleanPdfText = (s: string) => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').trim();

async function outlineByPage(doc: PDFDocumentProxy): Promise<Map<number, { title: string; section: string }>> {
  const map = new Map<number, { title: string; section: string }>();
  type Node = NonNullable<Awaited<ReturnType<PDFDocumentProxy['getOutline']>>>[number];
  const walk = async (nodes: Node[], parents: string[]) => {
    for (const n of nodes) {
      const title = cleanPdfText(n.title).replace(/[\n/]+/g, ' ').trim();
      try {
        const dest = typeof n.dest === 'string' ? await doc.getDestination(n.dest) : n.dest;
        if (dest && title) {
          const index = typeof dest[0] === 'number' ? dest[0] : await doc.getPageIndex(dest[0]);
          if (!map.has(index)) map.set(index, { title, section: parents.join('/') });
        }
      } catch { /* 깨진 목차 항목은 건너뛴다 */ }
      if (n.items?.length) await walk(n.items as Node[], title ? [...parents, title] : parents);
    }
  };
  await walk((await doc.getOutline()) ?? [], []);
  return map;
}

/** targetId가 없으면 새 노트북, 있으면 afterPageId 뒤에 삽입 */
export async function importPdf(file: File, onProgress: (done: number, total: number) => void, targetId?: string, afterPageId?: string): Promise<{ notebook: Notebook; firstPageId: string }> {
  const data = await file.arrayBuffer();
  let doc: PDFDocumentProxy;
  try { doc = await openPdf(data.slice(0)); }
  catch (e) {
    if ((e as Error).name === 'PasswordException') throw new Error('암호로 보호된 PDF는 가져올 수 없습니다.');
    throw new Error('PDF를 열 수 없습니다. 파일이 손상되었는지 확인하세요.');
  }
  const asset: Asset = { id: uid(), mime: 'application/pdf', name: file.name, size: data.byteLength, blob: new Blob([data], { type: 'application/pdf' }) };
  const name = file.name.replace(/\.pdf$/i, '');
  const notebook = (targetId ? await getNotebook(targetId) : undefined) ?? newNotebook(name);
  const pages: Page[] = [];
  try {
    const outline = await outlineByPage(doc);
    for (let i = 0; i < doc.numPages; i++) {
      const p = await doc.getPage(i + 1);
      const view = p.getViewport({ scale: 1 });
      const content = await p.getTextContent();
      const text = cleanPdfText(content.items.map((it) => ('str' in it ? it.str + (it.hasEOL ? '\n' : '') : '')).join(''));
      p.cleanup();
      const mark = outline.get(i);
      pages.push({
        ...newPage(notebook.id),
        width: view.width, height: view.height, paper: { template: 'blank', color: 'white' },
        pdf: { assetId: asset.id, pageIndex: i }, pdfText: text,
        title: mark?.title ?? (text.split('\n')[0]?.slice(0, 40) || `${name} ${i + 1}`),
        section: mark?.section ?? '',
      });
      onProgress(i + 1, doc.numPages);
    }
  } finally {
    await doc.loadingTask.destroy();
  }
  const ids = pages.map((p) => p.id);
  // 가져오는 동안 바뀌었을 수 있으므로 최신 순서에 삽입
  const latest = (targetId ? await getNotebook(targetId) : undefined) ?? notebook;
  const after = afterPageId ? latest.pageOrder.indexOf(afterPageId) : -1;
  latest.pageOrder.splice(after >= 0 ? after + 1 : latest.pageOrder.length, 0, ...ids);
  latest.lastPageId = ids[0];
  latest.updatedAt = Date.now();
  await saveNotebookWithPages(latest, pages, [asset]);
  return { notebook: latest, firstPageId: ids[0] };
}
