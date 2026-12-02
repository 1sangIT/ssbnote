import { listNotebooks } from '../core/db';
import { checkUrl, httpCall, receive, send, type Call, type RemoteSummary } from '../core/sync';
import { button, h, modal, progress, run, toast } from './dom';
import { confirmMerge, withNotebookLocks } from './files';

const KEY = 'ssbnote-sync';
interface Config { url: string; secret: string; last: Record<string, string> }
function config(): Config {
  try { return { url: '', secret: '', last: {}, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') }; }
  catch { return { url: '', secret: '', last: {} }; }
}
const save = (c: Config) => localStorage.setItem(KEY, JSON.stringify(c));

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
    const one = (id: string) => { m.close(); void run(async () => {
      const bar = progress('동기화');
      try { toast(MESSAGES[await transfer(call, modeOf(id), id, (t, d, n) => bar.update(d, n || 1, `${t} ${d} / ${n}`))], undefined, 6000); }
      finally { bar.close(); }
      await onChange();
    }, fail); };
    const all = () => { m.close(); void run(async () => {
      const bar = progress('전체 동기화');
      const count = { done: 0, cancelled: 0 };
      try {
        for (const [i, id] of ids.entries()) {
          const name = local.find((n) => n.id === id)?.name ?? remote.find((r) => r.id === id)?.name ?? '';
          const result = await transfer(call, modeOf(id), id, (t, d, n) => bar.update(i, ids.length, `${name} · ${t} ${d} / ${n}`));
          if (result === 'cancelled') count.cancelled++; else count.done++;
        }
      } finally { bar.close(); }
      toast(`${count.done}개 노트북을 동기화했습니다.${count.cancelled ? ` (${count.cancelled}개는 취소)` : ''}`, undefined, 6000);
      await onChange();
    }, fail); };
    const state = (id: string) => {
      const l = local.find((n) => n.id === id), r = remote.find((n) => n.id === id);
      if (!r) return '아직 Drive에 없음';
      if (!l) return 'Drive에만 있음';
      const last = c.last[id] ? Date.parse(c.last[id]) : 0;
      const theirs = !last || Date.parse(r.updatedAt) > last, mine = !last || l.updatedAt > last;
      return theirs && mine ? '양쪽에 변경 있음' : theirs ? 'Drive에 새 내용 있음' : mine ? '이 기기에 보낼 내용 있음' : '최신';
    };
    box.replaceChildren(
      ...(ids.length ? [button('전체 동기화', all, { class: 'primary' })] : []),
      ...ids.map((id) => h('div', { class: 'row between sync-row' },
        h('span', {}, h('strong', {}, local.find((n) => n.id === id)?.name ?? remote.find((r) => r.id === id)!.name), h('div', { class: 'muted' }, state(id))),
        button(modeOf(id) === 'sync' ? '동기화' : '이 기기로 받기', () => one(id)))),
      h('p', { class: 'muted' }, '동기화는 Drive의 내용을 먼저 받아 합친 뒤 이 기기의 변경을 올립니다. 자동으로 하지는 않습니다.'));
    if (!ids.length) box.prepend(h('p', { class: 'muted' }, '노트북이 없습니다.'));
  }, 'Drive 목록을 불러오지 못했습니다');
}
