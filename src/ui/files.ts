import { applyMerge, createBackup, parseBackup, planMerge, restoreBackup, type MergePlan, type ParsedBackup } from '../core/backup';
import type { ChangeKind } from '../core/merge';
import { collectGarbage, getAsset, getNotebook, putNotebook } from '../core/db';
import { uid, type Asset, type Page } from '../core/model';
import { exportPdf, type ExportEnv } from '../pdf/export';
import { importPdf } from '../pdf/import';
import { canvasBlob, drawTextObject, renderPage } from '../render/page';
import { button, confirmDialog, h, modal, progress, toast } from './dom';

export function pickFile(accept: string, capture?: string): Promise<File | undefined> {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept, capture, class: 'hidden-file' });
    input.addEventListener('change', () => { resolve(input.files?.[0]); input.remove(); });
    input.addEventListener('cancel', () => { resolve(undefined); input.remove(); });
    document.body.append(input);
    input.click();
  });
}

const stamp = () => { const d = new Date(), p = (n: number) => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`; };
export const safeName = (s: string) => s.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').trim().slice(0, 80) || 'ssbnote';
export const formatSize = (n: number) => (n > 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.ceil(n / 1e3)} KB`);

/** 사용자 동작(버튼) 안에서 저장/공유를 실행. 저장을 시작했으면 true */
export async function offerFile(blob: Blob, name: string, title: string, note = ''): Promise<boolean> {
  const url = URL.createObjectURL(blob);
  const file = new File([blob], name, { type: blob.type });
  let saved = false;
  const link = h('a', { class: 'button primary', href: url, download: name, onclick: () => { saved = true; setTimeout(() => m.close(), 200); } }, '파일 저장');
  const share = navigator.canShare?.({ files: [file] })
    ? button('공유…', () => void navigator.share({ files: [file] }).then(() => { saved = true; m.close(); }).catch(() => {}))
    : null;
  const m = modal(title, [h('p', {}, `${name} (${formatSize(blob.size)})`), h('p', { class: 'muted' }, note), h('div', { class: 'row' }, link, share)]);
  await m.result;
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return saved;
}

export async function backupFlow(ids?: string[], name = '전체'): Promise<void> {
  const p = progress('백업 만드는 중');
  let result;
  try { result = await createBackup(ids); } finally { p.close(); }
  const saved = await offerFile(result.blob, `${safeName(name)}-${stamp()}.ssbnote`, '백업 파일', '편집 가능한 ZIP 백업입니다. Google Drive, OneDrive, 로컬 폴더 등 이 브라우저 바깥에 보관하세요.');
  if (!saved) return;
  for (const id of result.notebookIds) {
    const n = await getNotebook(id);
    if (n) await putNotebook({ ...n, lastBackupAt: Date.now() });
  }
}

/** 해당 노트북들이 다른 탭에서 열려 있지 않을 때, 잠근 채로 실행 */
export async function withNotebookLocks<T>(ids: string[], task: () => Promise<T>): Promise<T> {
  if (!navigator.locks || !ids.length) return task();
  const [id, ...rest] = ids;
  return navigator.locks.request(`tour-note:${id}`, { ifAvailable: true }, async (lock) => {
    if (!lock) throw new Error('대상 노트북이 다른 탭에서 열려 있습니다. 해당 탭을 닫고 다시 시도하세요.');
    return withNotebookLocks(rest, task);
  }) as Promise<T>;
}

const KIND_NAMES: Record<ChangeKind, string> = { added: '새 페이지', updated: '상대 변경 반영', deleted: '삭제 반영', restored: '되살림', conflict: '충돌 (둘 다 보존)', kept: '이 기기 내용 유지' };

function describe(plan: MergePlan): Node[] {
  const out: Node[] = [];
  if (plan.added.length) out.push(h('p', {}, `새로 추가할 노트북: ${plan.added.join(', ')}`));
  for (const r of plan.results) {
    out.push(h('p', {}, h('strong', {}, r.notebook.name)));
    const kinds = (Object.keys(KIND_NAMES) as ChangeKind[]).map((k) => [k, r.changes.filter((c) => c.kind === k)] as const).filter(([, list]) => list.length);
    if (!kinds.length && !r.notes.length) out.push(h('p', { class: 'muted' }, '바뀌는 페이지가 없습니다.'));
    for (const [kind, list] of kinds) {
      out.push(h('div', { class: kind === 'conflict' ? 'warn' : '' }, `${KIND_NAMES[kind]} ${list.length}쪽`),
        h('ul', { class: 'muted' }, ...list.slice(0, 8).map((c) => h('li', {}, c.note ? `${c.title} — ${c.note}` : c.title)), list.length > 8 ? h('li', {}, `외 ${list.length - 8}쪽`) : null));
    }
    for (const n of r.notes) out.push(h('p', { class: 'muted' }, n));
  }
  return out;
}

/** 병합으로 바뀔 내용을 보여 주고 확인받는다 */
export async function confirmMerge(plan: MergePlan): Promise<boolean> {
  return (await modal('병합 미리 보기', describe(plan), [{ label: '취소', value: '' }, { label: '병합 적용', value: 'ok', primary: true }]).result) === 'ok';
}

export async function restoreFlow(): Promise<boolean> {
  const file = await pickFile('.ssbnote,.tournote,.zip,application/zip');
  if (!file) return false;
  const p = progress('백업 검사 중');
  let parsed: ParsedBackup;
  try { parsed = await parseBackup(file); } finally { p.close(); }
  const ids = parsed.notebooks.map((x) => x.notebook.id);
  const existing: string[] = [];
  for (const id of ids) { const n = await getNotebook(id); if (n) existing.push(`${n.name}${n.deletedAt ? ' (휴지통)' : ''}`); }
  const list = h('ul', {}, ...parsed.notebooks.map(({ notebook, pages }) => h('li', {}, `${notebook.name} · ${pages.filter((x) => !x.deletedAt).length}쪽`)));
  const choice = await modal('백업 가져오기', [
    h('p', {}, `${new Date(parsed.manifest.createdAt).toLocaleString('ko-KR')} 백업`), list,
    h('p', { class: 'muted' }, existing.length ? `이미 있는 노트북: ${existing.join(', ')}. "병합"은 양쪽의 수정 내용을 페이지 단위로 합칩니다.` : '이 기기에 없는 노트북입니다.'),
  ], [
    { label: '취소', value: '' },
    ...(existing.length ? [
      { label: '새 노트북으로 가져오기', value: 'new' },
      { label: '덮어쓰기', value: 'overwrite', danger: true },
      { label: '병합 (미리 보기)', value: 'merge', primary: true },
    ] : [{ label: '가져오기', value: 'add', primary: true }]),
  ]).result;
  if (!choice) return false;
  if (choice === 'merge') {
    const done = await withNotebookLocks(ids, async () => {
      const plan = await planMerge(parsed);
      if (!(await confirmMerge(plan))) return false;
      await applyMerge(plan);
      return true;
    });
    if (done) toast('병합했습니다. 다른 기기에도 맞추려면 지금 다시 백업해 옮기세요.', undefined, 6000);
    return done;
  }
  if (choice === 'overwrite' && !(await confirmDialog('덮어쓰기 확인', `${existing.join(', ')}의 현재 내용이 백업 시점으로 교체됩니다. 되돌릴 수 없습니다.`, '덮어쓰기', true))) return false;
  // 처음 가져올 때는 ID를 유지해야 나중에 원래 기기와 병합할 수 있다
  await withNotebookLocks(choice === 'new' ? [] : ids, () => restoreBackup(parsed, choice === 'new' ? 'new' : 'overwrite'));
  toast('가져오기가 완료되었습니다.');
  return true;
}

export async function importPdfFlow(targetId?: string, afterPageId?: string) {
  const file = await pickFile('application/pdf,.pdf');
  if (!file) return undefined;
  const p = progress('PDF 가져오는 중');
  try { return await importPdf(file, (d, t) => p.update(d, t, `${d} / ${t}쪽 읽는 중`), targetId, afterPageId); }
  finally { p.close(); }
}

const bytes = async (b: Blob) => new Uint8Array(await b.arrayBuffer());
export const browserExportEnv: ExportEnv = {
  loadAsset: async (id) => {
    const a = await getAsset(id);
    if (!a) throw new Error('이미지/PDF 자산을 찾을 수 없습니다.');
    return { data: await bytes(a.blob), mime: a.mime };
  },
  loadFont: async () => {
    const r = await fetch(new URL('fonts/NotoSansKR-Regular.ttf', document.baseURI));
    if (!r.ok) throw new Error('한글 글꼴을 불러올 수 없습니다.');
    return new Uint8Array(await r.arrayBuffer());
  },
  rasterPdfPage: async (page) => bytes(await canvasBlob(await renderPage({ ...page, objects: [], strokes: [] }, 2, 'main'))),
  rasterText: async (o, center) => {
    const c = document.createElement('canvas');
    c.width = Math.ceil(o.w * 3); c.height = Math.ceil(o.h * 3);
    const ctx = c.getContext('2d')!;
    ctx.scale(3, 3); ctx.translate(-o.x, -o.y);
    drawTextObject(ctx, o, center);
    return bytes(await canvasBlob(c));
  },
};

export async function exportPdfFlow(pages: Page[], name: string): Promise<void> {
  const p = progress('PDF 만드는 중');
  let result;
  try { result = await exportPdf(pages, browserExportEnv, (d, t) => p.update(d, t, `${d} / ${t}쪽`)); }
  finally { p.close(); }
  const note = result.warnings.slice(0, 5).join(' ');
  await offerFile(new Blob([result.bytes as BlobPart], { type: 'application/pdf' }), `${safeName(name)}-${stamp()}.pdf`, `PDF 출력 (${pages.length}쪽)`, note);
}

/** 이미지를 긴 변 2560px 이하로 줄인다. EXIF 회전을 반영하고, 투명도가 있으면 PNG를 유지 */
export async function prepareImage(file: Blob, name: string): Promise<{ asset: Asset; width: number; height: number }> {
  let bmp: ImageBitmap;
  try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch { throw new Error('이 브라우저에서 읽을 수 없는 이미지 형식입니다.'); }
  const k = Math.min(1, 2560 / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(bmp.width * k)); c.height = Math.max(1, Math.round(bmp.height * k));
  const ctx = c.getContext('2d')!;
  ctx.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  let png = false;
  if (file.type !== 'image/jpeg') {
    const data = ctx.getImageData(0, 0, c.width, c.height).data;
    for (let i = 3; i < data.length; i += 4) if (data[i] < 255) { png = true; break; }
  }
  let blob = await canvasBlob(c, png ? 'image/png' : 'image/jpeg', 0.9);
  // 스크린샷처럼 PNG가 크게 불리하지 않으면 원본(무손실)을 유지해 글자 가독성을 지킨다
  if (file.type === 'image/png' && k === 1 && file.size <= blob.size * 1.5) blob = file;
  return { asset: { id: uid(), mime: blob.type, name, size: blob.size, blob }, width: c.width, height: c.height };
}
