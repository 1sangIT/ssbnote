/**
 * 두 기기에서 따로 수정한 노트북을 페이지 단위로 합친다.
 *
 * 각 페이지·순서·이름이 "백업/병합 시점에 거쳐 온 상태의 해시 목록(계보)"을 기록한다.
 * 상대의 계보에 내 현재 상태가 있으면 상대가 더 새것이고, 그 반대면 내가 더 새것이다.
 * 어느 쪽도 증명되지 않으면 충돌로 보고 양쪽을 모두 보존한다. 기기 시계는 사용하지 않는다.
 */
import type { Notebook, Page } from './model';

export interface SyncState {
  pages: Record<string, string[]>;
  order: string[];
  meta: string[];
  /** 영구 삭제한 페이지 → 삭제 전까지 거쳐 온 상태 */
  purged: Record<string, string[]>;
  /** 이 기기에 이미 모두 합쳐진 Drive 버전. 같은 버전이면 다시 받을 필요가 없다. 병합하면 지워진다 */
  seen?: { rev: number; hash: string };
}
export interface NotebookData { notebook: Notebook; pages: Page[]; sync: SyncState }

export type ChangeKind = 'added' | 'updated' | 'deleted' | 'restored' | 'conflict' | 'kept';
export interface Change { kind: ChangeKind; title: string; note?: string }
export interface MergeResult extends NotebookData {
  changes: Change[];
  notes: string[];
}

export const emptySync = (): SyncState => ({ pages: {}, order: [], meta: [], purged: {} });
const LIMIT = 300;
export function union(...lists: (string[] | string | undefined)[]): string[] {
  return [...new Set(lists.flatMap((l) => l ?? []))].slice(-LIMIT);
}

/** 키 순서에 의존하지 않는 직렬화. false/undefined 속성은 없는 것과 같다. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.entries(v).filter(([, x]) => x !== undefined && x !== false).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}
/** 비보안 컨텍스트에서도 동작하는 53비트 해시 두 개 */
export function hashText(s: string): string {
  const run = (seed: number) => {
    let a = 0xdeadbeef ^ seed, b = 0x41c6ce57 ^ seed;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      a = Math.imul(a ^ c, 2654435761);
      b = Math.imul(b ^ c, 1597334677);
    }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
    b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
    return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
  };
  return run(1) + run(2);
}
export const pageHash = (p: Page) => hashText(canonical({
  title: p.title, section: p.section, bookmarked: p.bookmarked, level: p.level || undefined,
  tags: p.tags?.length ? p.tags : undefined, width: p.width, height: p.height,
  paper: p.paper, pdf: p.pdf, objects: p.objects, strokes: p.strokes, deleted: !!p.deletedAt,
}));
export function liveOrder(n: Notebook, pages: Page[]): string[] {
  const live = new Set(pages.filter((p) => !p.deletedAt).map((p) => p.id));
  const ordered = n.pageOrder.filter((id) => live.delete(id));
  return [...ordered, ...live];
}
export const orderHash = (ids: string[]) => hashText(ids.join('\n'));
export const metaHash = (n: Notebook) => hashText(canonical({
  name: n.name, paper: n.defaultPaper, outline: n.outline?.length ? n.outline : undefined,
}));

/** 현재 상태를 계보에 기록한다(백업할 때 호출). */
export function recordState(d: NotebookData): SyncState {
  const s = structuredClone(d.sync);
  for (const p of d.pages) s.pages[p.id] = union(s.pages[p.id], pageHash(p));
  s.order = union(s.order, orderHash(liveOrder(d.notebook, d.pages)));
  s.meta = union(s.meta, metaHash(d.notebook));
  return s;
}

type Side = 'same' | 'incoming' | 'local' | 'conflict';
function compare(localHash: string, localLine: string[], inHash: string, inLine: string[]): Side {
  if (localHash === inHash) return 'same';
  const incomingNewer = inLine.includes(localHash);
  const localNewer = localLine.includes(inHash);
  return incomingNewer === localNewer ? 'conflict' : incomingNewer ? 'incoming' : 'local';
}

export function mergeNotebook(local: NotebookData, incoming: NotebookData, now = Date.now()): MergeResult {
  const L = new Map(local.pages.map((p) => [p.id, p]));
  const R = new Map(incoming.pages.map((p) => [p.id, p]));
  const result = new Map(L);
  const sync: SyncState = { pages: { ...local.sync.pages }, order: [], meta: [], purged: { ...incoming.sync.purged, ...local.sync.purged } };
  const changes: Change[] = [];
  const notes: string[] = [];
  const copies: { after: string; id: string }[] = [];
  const log = (kind: ChangeKind, p: Page, note?: string) => changes.push({ kind, title: p.title || '제목 없음', note });
  const incomingKind = (before: Page, after: Page): ChangeKind => (after.deletedAt && !before.deletedAt ? 'deleted' : before.deletedAt && !after.deletedAt ? 'restored' : 'updated');

  for (const id of new Set([...L.keys(), ...R.keys()])) {
    const a = L.get(id), b = R.get(id);
    const al = local.sync.pages[id] ?? [], bl = incoming.sync.pages[id] ?? [];
    const ah = a && pageHash(a), bh = b && pageHash(b);
    if (a && b) {
      const side = compare(ah!, al, bh!, bl);
      if (side === 'incoming') { result.set(id, b); log(incomingKind(a, b), b); }
      else if (side === 'local') log('kept', a);
      else if (side === 'conflict') {
        if (a.deletedAt && !b.deletedAt) { result.set(id, b); log('restored', b, '한쪽에서 삭제하고 다른 쪽에서 수정해 수정본을 살립니다'); }
        else if (b.deletedAt && !a.deletedAt) log('kept', a, '상대가 삭제했지만 여기서 수정해 유지합니다');
        else if (!a.deletedAt) {
          const copyId = `${id}~${bh!.slice(0, 10)}`;
          if (!L.has(copyId) && !R.has(copyId) && !sync.purged[copyId]) {
            const copy: Page = { ...structuredClone(b), id: copyId, notebookId: local.notebook.id, title: `${b.title || '제목 없음'} (충돌 사본)`, updatedAt: now };
            result.set(copyId, copy);
            sync.pages[copyId] = [pageHash(copy)];
            copies.push({ after: id, id: copyId });
            log('conflict', a, '양쪽에서 수정했습니다. 이 기기 내용은 그대로 두고 상대 내용을 다음 쪽에 추가합니다');
          }
        }
      }
    } else if (b) {
      if (sync.purged[id]) {
        // 여기서 영구 삭제한 페이지: 상대에게 남아 있으면 휴지통으로만 되살린다
        if (!b.deletedAt) { result.set(id, { ...b, deletedAt: now }); log('deleted', b, '영구 삭제했던 페이지라 "삭제한 페이지"에 넣습니다'); }
      } else { result.set(id, b); if (!b.deletedAt) log('added', b); }
    } else if (a && incoming.sync.purged[id] && !a.deletedAt) {
      if (incoming.sync.purged[id].includes(ah!)) { result.set(id, { ...a, deletedAt: now }); log('deleted', a, '상대가 영구 삭제해 "삭제한 페이지"로 옮깁니다'); }
      else log('kept', a, '상대가 삭제했지만 여기서 수정해 유지합니다');
    }
    sync.pages[id] = union(al, bl, ah, bh);
  }
  for (const id of result.keys()) delete sync.purged[id];

  // ---------- 순서 ----------
  const ao = liveOrder(local.notebook, local.pages), bo = liveOrder(incoming.notebook, incoming.pages);
  const aoh = orderHash(ao), boh = orderHash(bo);
  const orderSide = compare(aoh, local.sync.order, boh, incoming.sync.order);
  const [base, other] = orderSide === 'incoming' ? [bo, ao] : [ao, bo];
  if (orderSide === 'conflict') {
    const common = new Set(ao.filter((id) => bo.includes(id)));
    if (ao.filter((id) => common.has(id)).join() !== bo.filter((id) => common.has(id)).join()) notes.push('양쪽에서 페이지 순서를 바꿔 이 기기의 순서를 유지합니다.');
  }
  const alive = (id: string) => { const p = result.get(id); return !!p && !p.deletedAt; };
  const order = base.filter(alive);
  const insertAfter = (id: string, list: string[]) => {
    if (order.includes(id) || !alive(id)) return;
    const i = list.indexOf(id);
    if (i < 0) { order.push(id); return; }
    for (let k = i - 1; k >= 0; k--) {
      const at = order.indexOf(list[k]);
      if (at < 0) continue;
      // 같은 자리에 이쪽에만 있는 페이지가 있으면 그 뒤에 둔다
      let to = at + 1;
      while (to < order.length && !list.includes(order[to])) to++;
      order.splice(to, 0, id);
      return;
    }
    order.unshift(id);
  };
  for (const id of other) insertAfter(id, other);
  for (const c of copies) { const at = order.indexOf(c.after); order.splice(at >= 0 ? at + 1 : order.length, 0, c.id); }
  for (const id of result.keys()) insertAfter(id, []);
  sync.order = union(local.sync.order, incoming.sync.order, aoh, boh);
  if (orderSide === 'incoming') notes.push('페이지 순서는 가져온 파일을 따릅니다.');

  // ---------- 이름·기본 종이 ----------
  const am = metaHash(local.notebook), bm = metaHash(incoming.notebook);
  const metaSide = compare(am, local.sync.meta, bm, incoming.sync.meta);
  const notebook: Notebook = { ...local.notebook, pageOrder: order };
  if (metaSide === 'incoming') {
    notebook.name = incoming.notebook.name;
    notebook.defaultPaper = incoming.notebook.defaultPaper;
    if (incoming.notebook.outline) notebook.outline = structuredClone(incoming.notebook.outline);
    else delete notebook.outline;
    notes.push(`노트북 이름/기본 종이를 가져온 파일에 맞춥니다: ${notebook.name}`);
  } else if (metaSide === 'conflict') notes.push('양쪽의 노트북 이름/기본 종이가 달라 이 기기의 값을 유지합니다.');
  sync.meta = union(local.sync.meta, incoming.sync.meta, am, bm);
  if (local.notebook.deletedAt) notes.push('휴지통에 있던 노트북을 되살립니다.');
  delete notebook.deletedAt;
  if (!notebook.lastPageId || !alive(notebook.lastPageId)) notebook.lastPageId = order[0];
  notebook.updatedAt = changes.some((c) => c.kind !== 'kept') || metaSide === 'incoming' || orderSide === 'incoming'
    ? Math.max(local.notebook.updatedAt, incoming.notebook.updatedAt, now) : local.notebook.updatedAt;
  return { notebook, pages: [...result.values()], sync, changes, notes };
}
