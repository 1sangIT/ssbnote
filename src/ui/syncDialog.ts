import { getNotebook, getPages, listNotebooks } from '../core/db';
import { checkUrl, httpCall, pdfHash, receive, send, splitBlob, uploadParts, type Call, type RemoteSummary } from '../core/sync';
import { exportPdf } from '../pdf/export';
import { button, h, modal, progress, run, toast } from './dom';
import { browserExportEnv, confirmMerge, withNotebookLocks } from './files';

const KEY = 'ssbnote-sync';
interface Config { url: string; secret: string; last: Record<string, string>; exportPdf?: boolean; /** 노트별로 마지막에 올린 AI용 PDF의 지문 */ pdf?: Record<string, string> }
function config(): Config {
  try { return { url: '', secret: '', last: {}, exportPdf: false, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') }; }
  catch { return { url: '', secret: '', last: {}, exportPdf: false }; }
}
const save = (c: Config) => localStorage.setItem(KEY, JSON.stringify(c));

const MAX_AI_PDF_BYTES = 32 * 1024 * 1024;
async function uploadAiPdf(call: Call, id: string, changed: boolean, report?: (message: string, done: number, total: number) => void): Promise<'ok' | 'same' | 'skipped' | 'too_large' | 'unsupported'> {
  const nb = await getNotebook(id);
  if (!nb || nb.deletedAt) return 'skipped';
  const pages = await getPages(nb);
  if (!pages.length) return 'skipped';
  const hash = pdfHash(nb, pages, config().url);
  if (!changed && config().pdf?.[id] === hash) return 'same';
  const { bytes } = await exportPdf(pages, browserExportEnv, (d, t) => report?.('AI용 PDF 만드는 중', d, t));
  if (bytes.length > MAX_AI_PDF_BYTES) return 'too_large';
  const key = `p-${id}-${Date.now().toString(36)}`;
  const parts = splitBlob(key, new Blob([bytes as BlobPart]));
  await uploadParts(call, parts, (d, n) => report?.('AI용 PDF 올리는 중', d, n));
  try {
    await call('commitPdf', { id, name: nb.name, key, parts: parts.length, size: bytes.length });
    const c = config(); c.pdf = { ...c.pdf, [id]: hash }; save(c);
    return 'ok';
  } catch (e) {
    if (String((e as Error)?.message || e).includes('알 수 없는 요청')) return 'unsupported';
    throw e;
  }
}

/** 연결 설정. 비밀번호는 이 브라우저에만 저장되며 백업 파일에는 들어가지 않는다. */
async function settingsForm(): Promise<boolean> {
  const c = config();
  const url = h('input', { type: 'url', value: c.url, placeholder: 'https://script.google.com/macros/s/…/exec', autocomplete: 'off' });
  const secret = h('input', { type: 'password', value: c.secret, autocomplete: 'off' });
  const ok = await modal('Drive 연결 설정', [
    h('label', { class: 'field' }, 'Apps Script 웹 앱 주소', url),
    h('label', { class: 'field' }, '비밀번호 (스크립트의 API_SECRET)', secret),
    h('p', { class: 'muted' }, '비밀번호는 이 브라우저에 저장됩니다. 공용 기기에서는 사용하지 마세요. 두 칸을 비우고 저장하면 연결이 해제됩니다.'),
  ], [{ label: '취소', value: '' }, { label: '연결 확인 후 저장', value: 'ok', primary: true }]).result;
  if (!ok) return false;
  if (!url.value.trim() && !secret.value) { save({ ...c, url: '', secret: '' }); toast('연결을 해제했습니다.'); return false; }
  let saved = false;
  await run(async () => {
    const endpoint = checkUrl(url.value);
    await httpCall(endpoint, secret.value)('ping');
    save({ ...c, url: endpoint, secret: secret.value });
    saved = true;
    toast('Google Drive에 연결했습니다.');
  }, '연결하지 못했습니다');
  return saved;
}

type Mode = 'sync' | 'receive';
const MESSAGES = { sent: '동기화했습니다.', unchanged: '동기화했습니다. 이미 같은 상태입니다.', applied: '받아서 합쳤습니다.', cancelled: '취소했습니다. 이 기기의 데이터는 바뀌지 않았습니다.', none: 'Drive에 이 노트북이 아직 없습니다.' };

/** 동기화 = 먼저 받아 합친 뒤 올린다(send가 그렇게 동작). Drive에만 있는 노트북은 받기만 한다 */
async function transfer(call: Call, mode: Mode, id: string, report?: (message: string, done: number, total: number) => void): Promise<keyof typeof MESSAGES> {
  const result = await withNotebookLocks([id], () => (mode === 'sync' ? send(call, id, confirmMerge, report) : receive(call, id, confirmMerge, report)));
  if (result !== 'cancelled' && result !== 'none') { const c = config(); c.last[id] = new Date().toISOString(); save(c); }
  return result;
}

export async function syncDialog(onChange: () => Promise<void>): Promise<void> {
  if (!config().url && !(await settingsForm())) return;
  const box = h('div', { class: 'menu-list' }, h('p', { class: 'muted' }, 'Drive 목록을 불러오는 중…'));
  const m = modal('Drive 동기화', box, [{ label: '닫기', value: '' }, { label: '연결 설정', value: 'settings' }]);
  void m.result.then((v) => { if (v === 'settings') void settingsForm(); });
  await run(async () => {
    const c = config();
    const call = httpCall(c.url, c.secret);
    const remote: RemoteSummary[] = (await call('list')).notebooks;
    const local = await listNotebooks();
    const ids = [...new Set([...local.map((n) => n.id), ...remote.map((r) => r.id)])];
    const fail = '동기화에 실패했습니다. 이 기기의 데이터는 안전합니다';
    const modeOf = (id: string): Mode => (local.some((n) => n.id === id) ? 'sync' : 'receive');
    const state = (id: string) => {
      const l = local.find((n) => n.id === id), r = remote.find((n) => n.id === id);
      if (!r) return '아직 Drive에 없음 → 올리기';
      if (!l) return 'Drive에만 있음 → 받기';
      const last = c.last[id] ? Date.parse(c.last[id]) : 0;
      const theirs = !last || Date.parse(r.updatedAt) > last, mine = !last || l.updatedAt > last;
      return theirs && mine ? '양쪽에 변경 있음' : theirs ? 'Drive에 새 내용 있음' : mine ? '이 기기에 보낼 내용 있음' : '최신';
    };
    const nameOf = (id: string) => local.find((n) => n.id === id)?.name ?? remote.find((r) => r.id === id)?.name ?? '';
    // 처음에는 바뀐 노트북만 선택해 둔다. 이미 최신인 것은 건너뛴다
    const picked = new Set(ids.filter((id) => state(id) !== '최신'));
    const pdfBox = h('input', { type: 'checkbox' });
    pdfBox.checked = !!c.exportPdf;
    pdfBox.addEventListener('change', () => { const cur = config(); cur.exportPdf = pdfBox.checked; if (!pdfBox.checked) delete cur.pdf; save(cur); });
    const go = () => { const list = ids.filter((id) => picked.has(id)); if (!list.length) return; m.close(); void run(async () => {
      const bar = progress('동기화');
      const count = { done: 0, cancelled: 0, pdfOk: 0, pdfSame: 0, pdfTooLarge: 0 };
      let pdfUnsupported = false;
      let single: keyof typeof MESSAGES = 'sent';
      try {
        for (const [i, id] of list.entries()) {
          const result = await transfer(call, modeOf(id), id, (t, d, n) => bar.update(i, list.length, `${nameOf(id)} · ${t} ${d} / ${n}`));
          single = result;
          if (result === 'cancelled') { count.cancelled++; continue; }
          count.done++;
          if (pdfBox.checked && !pdfUnsupported && result !== 'none') {
            const pr = await uploadAiPdf(call, id, result === 'sent', (t, d, n) => bar.update(i, list.length, `${nameOf(id)} · ${t} ${d} / ${n}`));
            if (pr === 'ok') count.pdfOk++;
            else if (pr === 'same') count.pdfSame++;
            else if (pr === 'too_large') count.pdfTooLarge++;
            else if (pr === 'unsupported') pdfUnsupported = true;
          }
        }
      } finally { bar.close(); }
      let msg = list.length === 1 ? MESSAGES[single] : `${count.done}개 노트북을 동기화했습니다.${count.cancelled ? ` (${count.cancelled}개는 취소)` : ''}`;
      if (count.pdfOk) msg += ` AI용 PDF ${count.pdfOk}개 저장됨.`;
      if (count.pdfSame) msg += ` (바뀌지 않은 PDF ${count.pdfSame}개는 건너뜀)`;
      if (count.pdfTooLarge) msg += ` (32MB 초과 ${count.pdfTooLarge}개 PDF 생략)`;
      if (pdfUnsupported) msg += ' (AI용 PDF 저장은 Apps Script 최신 재배포 필요)';
      toast(msg, undefined, 7000);
      await onChange();
    }, fail); };
    const syncBtn = button('', go, { class: 'primary' });
    const allBox = h('input', { type: 'checkbox' });
    const boxes = new Map<string, HTMLInputElement>();
    const refresh = () => {
      syncBtn.textContent = picked.size ? `선택한 ${picked.size}개 동기화` : '동기화할 노트북을 고르세요';
      syncBtn.disabled = !picked.size;
      allBox.checked = picked.size === ids.length;
      allBox.indeterminate = picked.size > 0 && picked.size < ids.length;
    };
    allBox.addEventListener('change', () => { for (const [id, b] of boxes) { b.checked = allBox.checked; if (allBox.checked) picked.add(id); else picked.delete(id); } refresh(); });
    const rows = ids.map((id) => {
      const b = h('input', { type: 'checkbox', 'aria-label': `${nameOf(id)} 선택` });
      b.checked = picked.has(id);
      b.addEventListener('change', () => { if (b.checked) picked.add(id); else picked.delete(id); refresh(); });
      boxes.set(id, b);
      return h('label', { class: 'row sync-row' }, b, h('span', {}, h('strong', {}, nameOf(id)), h('div', { class: 'muted' }, state(id))));
    });
    refresh();
    box.replaceChildren(
      ...(ids.length ? [
        h('label', { class: 'row sync-all' }, allBox, h('strong', {}, '전체 선택')),
        ...rows,
        h('label', { class: 'row sync-row' }, pdfBox, h('span', {}, h('strong', {}, 'AI 열람용 PDF 함께 저장'), h('div', { class: 'muted' }, 'Drive의 SSBNOTE_Sync/AI_PDF 폴더에 노트당 최신 PDF 1개만 덮어씁니다. 바뀌지 않은 노트는 건너뜁니다(껐다 켜면 모두 다시 저장).'))),
        syncBtn,
      ] : [h('p', { class: 'muted' }, '노트북이 없습니다.')]),
      h('p', { class: 'muted' }, '동기화는 Drive의 내용을 먼저 받아 합친 뒤 이 기기의 변경을 올립니다. 자동으로 하지는 않습니다.'));
  }, 'Drive 목록을 불러오지 못했습니다');
}
