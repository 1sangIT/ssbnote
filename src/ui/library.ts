import { createNotebook, duplicateNotebook, getNotebook, getPages, listNotebooks, purgeNotebook, putNotebook } from '../core/db';
import { newNotebook, type Notebook } from '../core/model';
import { button, confirmDialog, h, menu, modal, promptDialog, run, toast } from './dom';
import { backupFlow, formatSize, importPdfFlow, restoreFlow } from './files';
import { presetFieldsWithPreview } from './paperDialog';
import { settingsDialog } from './settingsDialog';
import { syncDialog } from './syncDialog';
import { APP_VERSION, checkForUpdate } from './updater';

const when = (t?: number) => (t ? new Date(t).toLocaleString('ko-KR', { dateStyle: 'medium', timeStyle: 'short' }) : '없음');

/** 다른 탭에서 열려 있지 않을 때만 실행 */
async function exclusive(id: string, task: () => Promise<void>) {
  if (!navigator.locks) return task();
  await navigator.locks.request(`tour-note:${id}`, { ifAvailable: true }, async (lock) => {
    if (!lock) throw new Error('이 노트북이 다른 탭에서 열려 있습니다. 닫고 다시 시도하세요.');
    await task();
  });
}

export async function openLibrary(root: HTMLElement): Promise<{ close: () => Promise<void> }> {
  const list = h('div', { class: 'notebooks' });
  const storage = h('div', { class: 'storage muted' });
  const act = (task: () => Promise<unknown>, failure?: string) => void run(async () => { await task(); await render(); }, failure);

  async function create() {
    const name = h('input', { type: 'text', placeholder: '예: CES 2027, MWC 2027, 개인 노트', autocomplete: 'off' });
    const fields = presetFieldsWithPreview(newNotebook('').defaultPaper);
    const cover = h('input', { type: 'checkbox' });
    cover.checked = true;
    const ok = await modal('새 노트북', [h('label', { class: 'field' }, '이름', name), h('label', { class: 'check' }, cover, '첫 쪽에 이름을 큰 글씨로 넣기'), ...fields.nodes], [{ label: '취소', value: '' }, { label: '만들기', value: 'ok', primary: true }]).result;
    if (!ok) return;
    await run(async () => {
      const n = await createNotebook(newNotebook(name.value.trim() || '새 노트북', fields.value), cover.checked);
      location.hash = `#/n/${n.id}`;
    });
  }
  async function rename(n: Notebook) {
    const name = await promptDialog('이름 변경', '노트북 이름', n.name);
    if (name) act(() => exclusive(n.id, async () => putNotebook({ ...(await getNotebook(n.id))!, name, updatedAt: Date.now() })));
  }
  async function remove(n: Notebook) {
    if (!(await confirmDialog('노트북 삭제', `"${n.name}"을(를) 휴지통으로 옮깁니다. 휴지통에서 복구할 수 있습니다.`, '삭제', true))) return;
    const set = async (deletedAt?: number) => exclusive(n.id, async () => { const x = (await getNotebook(n.id))!; if (deletedAt) x.deletedAt = deletedAt; else delete x.deletedAt; await putNotebook(x); });
    act(async () => { await set(Date.now()); toast('휴지통으로 옮겼습니다.', { label: '되돌리기', run: () => act(() => set()) }); });
  }
  async function trash() {
    const deleted = await listNotebooks(true);
    const box = h('div', { class: 'menu-list' });
    const m = modal('휴지통', box);
    if (!deleted.length) box.append(h('p', { class: 'muted' }, '비어 있습니다.'));
    for (const n of deleted) box.append(h('div', { class: 'row between' }, h('span', {}, `${n.name} · ${when(n.deletedAt)} 삭제`), h('span', { class: 'row' },
      button('복구', () => { m.close(); act(async () => { const x = { ...n }; delete x.deletedAt; await putNotebook(x); }); }),
      button('영구 삭제', () => void (async () => {
        if (!(await confirmDialog('영구 삭제', `"${n.name}"의 모든 페이지가 삭제되며 복구할 수 없습니다. 필요하면 먼저 백업하세요.`, '영구 삭제', true))) return;
        m.close();
        act(() => exclusive(n.id, () => purgeNotebook(n.id)));
      })(), { class: 'danger' }),
      button('백업', () => { m.close(); act(() => backupFlow([n.id], n.name)); }))));
  }

  async function storageInfo() {
    const parts: (Node | string)[] = ['데이터는 이 브라우저 안에 저장됩니다(Drive 동기화는 직접 보낼 때만). 브라우저 데이터를 삭제하거나 저장 공간이 부족해 브라우저가 정리하면 사라질 수 있으니 정기적으로 백업하세요. '];
    const estimate = await navigator.storage?.estimate?.();
    if (estimate?.usage !== undefined) parts.push(`사용 ${formatSize(estimate.usage)}${estimate.quota ? ` / 허용 약 ${formatSize(estimate.quota)}` : ''}. `);
    if (estimate?.quota && estimate.usage! / estimate.quota > 0.8) parts.push(h('strong', { class: 'warn' }, '저장 공간이 80% 이상 찼습니다! '));
    const persisted = await navigator.storage?.persisted?.();
    if (persisted) parts.push('영구 저장: 허용됨(보장은 아닙니다).');
    else if (typeof navigator.storage?.persist === 'function') parts.push(button('영구 저장 요청', () => void navigator.storage.persist().then((ok) => { toast(ok ? '브라우저가 영구 저장을 허용했습니다.' : '브라우저가 허용하지 않았습니다. 앱으로 설치하면 허용될 수 있습니다.'); void storageInfo(); })));
    else parts.push('이 주소/브라우저에서는 영구 저장 요청을 지원하지 않습니다.');
    if (!('serviceWorker' in navigator) || !window.isSecureContext) parts.push(h('div', { class: 'warn' }, '⚠ 이 접속 방식(비 HTTPS)에서는 오프라인 실행이 지원되지 않습니다.'));
    else if (!navigator.serviceWorker.controller) parts.push(h('div', {}, '오프라인 준비: 아직 캐시 중이거나 개발 모드입니다. 설치 후 한 번 새로고침해 확인하세요.'));
    else parts.push(h('div', {}, '오프라인 실행 준비가 완료되었습니다.'));
    storage.replaceChildren(...parts);
  }

  async function render() {
    const notebooks = await listNotebooks();
    const cards = await Promise.all(notebooks.map(async (n, i) => {
      const count = (await getPages(n)).length;
      return h('div', { class: 'nb' },
        h('a', { href: `#/n/${n.id}`, class: 'nb-open' },
          h('strong', {}, n.name, i === 0 ? h('span', { class: 'badge' }, '최근') : null),
          h('span', { class: 'muted' }, `${count}쪽 · 마지막 작업 ${when(n.openedAt)}`),
          h('span', { class: n.lastBackupAt && n.lastBackupAt >= n.updatedAt ? 'muted' : 'warn' }, `마지막 백업: ${when(n.lastBackupAt)}${n.lastBackupAt && n.lastBackupAt < n.updatedAt ? ' (이후 변경 있음)' : ''}`)),
        button('⋯', () => menu(n.name, [
          { label: '이름 변경', run: () => void rename(n) },
          { label: '복제', run: () => act(() => duplicateNotebook(n.id, `${n.name} 복사본`)) },
          { label: '백업', run: () => act(() => backupFlow([n.id], n.name), '백업에 실패했습니다') },
          { label: '삭제', run: () => void remove(n), danger: true },
        ]), { class: 'icon', 'aria-label': `${n.name} 메뉴` }));
    }));
    list.replaceChildren(...(cards.length ? cards : [h('p', { class: 'muted empty' }, '노트북이 없습니다. 새로 만들거나 PDF를 가져오세요.')]));
    await storageInfo();
  }

  root.replaceChildren(h('div', { class: 'library' },
    h('header', { class: 'topbar' },
      h('h1', {}, 'SSBNOTE ', h('span', { class: 'app-ver' }, APP_VERSION)),
      h('span', { class: 'row' }, button('업데이트', () => void checkForUpdate()), button('설정', () => void settingsDialog()))),
    h('div', { class: 'actions' },
      button('+ 새 노트북', () => void create(), { class: 'primary' }),
      button('PDF 가져오기', () => void run(async () => { const r = await importPdfFlow(); if (r) location.hash = `#/n/${r.notebook.id}`; }, 'PDF를 가져오지 못했습니다')),
      button('Drive 동기화', () => void syncDialog(render)),
      button('전체 백업', () => act(() => backupFlow(), '백업에 실패했습니다')),
      button('백업 가져오기', () => act(restoreFlow, '가져오기에 실패했습니다. 기존 데이터는 그대로입니다')),
      button('휴지통', () => void trash()),
      h('a', { href: '#/lab', class: 'button' }, '펜 테스트')),
    list, storage));
  await render();
  return { close: async () => { document.querySelectorAll('dialog').forEach((d) => d.remove()); } };
}
