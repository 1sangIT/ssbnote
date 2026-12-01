type Attrs = Record<string, unknown>;
type Child = Node | string | null | undefined | false;

/** 텍스트는 항상 textContent로 들어가므로 사용자 입력이 HTML로 해석되지 않는다 */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false || v === null) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v as EventListener);
    else if (k === 'class') el.className = String(v);
    else if (k === 'value') (el as HTMLInputElement).value = String(v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  el.append(...children.filter((c): c is Node | string => c !== null && c !== undefined && c !== false));
  return el;
}

export const button = (label: string, onclick: () => void, attrs: Attrs = {}) => h('button', { type: 'button', onclick, ...attrs }, label);

export function toast(message: string, action?: { label: string; run: () => void }, ms = 3500): void {
  let host = document.querySelector('.toasts');
  if (!host) document.body.append((host = h('div', { class: 'toasts', 'aria-live': 'polite' })));
  const el = h('div', { class: 'toast' }, message);
  if (action) el.append(button(action.label, () => { el.remove(); action.run(); }));
  host.append(el);
  setTimeout(() => el.remove(), action ? Math.max(ms, 8000) : ms);
}

export interface Modal { el: HTMLDialogElement; close: (value?: string) => void; result: Promise<string> }

export function modal(title: string, body: Node | Node[], actions: { label: string; value: string; primary?: boolean; danger?: boolean }[] = [{ label: '닫기', value: '' }]): Modal {
  const el = h('dialog', { class: 'modal' });
  let done: (v: string) => void;
  const result = new Promise<string>((r) => (done = r));
  const close = (value = '') => { if (!el.isConnected) return; el.close(); el.remove(); done(value); };
  const form = h('form', { method: 'dialog', onsubmit: (e: Event) => { e.preventDefault(); const p = actions.find((a) => a.primary); if (p) close(p.value); } },
    h('h2', {}, title),
    h('div', { class: 'modal-body' }, ...(Array.isArray(body) ? body : [body])),
    h('div', { class: 'modal-actions' }, ...actions.map((a) =>
      button(a.label, () => close(a.value), { class: a.primary ? 'primary' : a.danger ? 'danger' : '' }))),
  );
  // Enter 키 제출용
  form.append(h('button', { type: 'submit', hidden: true }));
  el.append(form);
  el.addEventListener('cancel', (e) => { e.preventDefault(); if (actions.length) close(); });
  document.body.append(el);
  el.showModal();
  return { el, close, result };
}

export async function confirmDialog(title: string, message: string, okLabel = '확인', danger = false): Promise<boolean> {
  return (await modal(title, h('p', {}, message), [{ label: '취소', value: '' }, { label: okLabel, value: 'ok', primary: !danger, danger }]).result) === 'ok';
}

export async function promptDialog(title: string, label: string, value = ''): Promise<string | undefined> {
  const input = h('input', { type: 'text', value, autocomplete: 'off' });
  const m = modal(title, h('label', { class: 'field' }, label, input), [{ label: '취소', value: '' }, { label: '확인', value: 'ok', primary: true }]);
  input.select();
  return (await m.result) === 'ok' && input.value.trim() ? input.value.trim() : undefined;
}

export function menu(title: string, items: ({ label: string; run: () => void; danger?: boolean } | false)[]): void {
  const list = h('div', { class: 'menu-list' });
  const m = modal(title, list);
  for (const item of items) if (item) list.append(button(item.label, () => { m.close(); item.run(); }, { class: item.danger ? 'danger' : '' }));
}

export function select<T extends string>(options: [T, string][], value: T, onchange?: (v: T) => void): HTMLSelectElement {
  const el = h('select', {}, ...options.map(([v, l]) => h('option', { value: v }, l)));
  el.value = value;
  if (onchange) el.addEventListener('change', () => onchange(el.value as T));
  return el;
}

export function progress(title: string): { update: (done: number, total: number, text?: string) => void; close: () => void } {
  const bar = h('progress', { max: 1 });
  const text = h('p', {}, '준비 중…');
  const m = modal(title, [text, bar], []);
  return {
    update: (d, t, label) => { bar.value = d / t; text.textContent = label ?? `${d} / ${t}`; },
    close: () => m.close(),
  };
}

export async function run(task: () => Promise<unknown>, failure = '작업에 실패했습니다'): Promise<void> {
  try { await task(); }
  catch (e) {
    console.error(e);
    const quota = (e as DOMException)?.name === 'QuotaExceededError';
    modal(failure, h('p', {}, quota ? '저장 공간이 부족합니다. 기존 데이터는 변경되지 않았습니다. 백업 후 불필요한 노트북을 영구 삭제하거나 기기 공간을 확보하세요.' : String((e as Error)?.message || e)));
  }
}
