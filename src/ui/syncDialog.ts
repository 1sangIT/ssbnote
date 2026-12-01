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

async function transfer(call: Call, direction: 'send' | 'receive', id: string): Promise<void> {
  const bar = progress(direction === 'send' ? 'Drive로 보내기' : 'Drive에서 받기');
  const report = (message: string, done: number, total: number) => bar.update(done, total || 1, `${message} ${done} / ${total}`);
  try {
    // 진행 창 위에 미리 보기 창이 뜬다
    const result = await withNotebookLocks([id], () => (direction === 'send' ? send(call, id, confirmMerge, report) : receive(call, id, confirmMerge, report)));
    const messages = { sent: 'Drive로 보냈습니다.', applied: '받아서 합쳤습니다. 이 기기의 변경도 전하려면 "보내기"를 누르세요.', unchanged: '새로 바뀐 내용이 없습니다.', cancelled: '취소했습니다. 이 기기의 데이터는 바뀌지 않았습니다.', none: 'Drive에 이 노트북이 아직 없습니다.' };
    if (result !== 'cancelled' && result !== 'none') { const c = config(); c.last[id] = new Date().toISOString(); save(c); }
    toast(messages[result], undefined, 6000);
  } finally { bar.close(); }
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
    const when = (s?: string) => (s ? new Date(s).toLocaleString('ko-KR', { dateStyle: 'short', timeStyle: 'short' }) : '없음');
    const go = (direction: 'send' | 'receive', id: string) => { m.close(); void run(async () => { await transfer(call, direction, id); await onChange(); }, '동기화에 실패했습니다. 이 기기의 데이터는 안전합니다'); };
    box.replaceChildren(h('p', { class: 'muted' }, '"보내기"는 먼저 받아 합친 뒤 올립니다. 자동으로 동기화되지는 않습니다.'), ...ids.map((id) => {
      const l = local.find((n) => n.id === id), r = remote.find((n) => n.id === id);
      return h('div', { class: 'row between sync-row' },
        h('span', {}, h('strong', {}, l?.name ?? r!.name), h('div', { class: 'muted' }, `${r ? `Drive ${r.pages}쪽 · ${when(r.updatedAt)}` : 'Drive에 없음'}${l ? ` · 이 기기 동기화 ${when(c.last[id])}` : ' · 이 기기에 없음'}`)),
        h('span', { class: 'row' }, r ? button('받기', () => go('receive', id)) : null, l ? button('보내기', () => go('send', id), { class: 'primary' }) : null));
    }));
    if (!ids.length) box.append(h('p', { class: 'muted' }, '노트북이 없습니다.'));
  }, 'Drive 목록을 불러오지 못했습니다');
}
