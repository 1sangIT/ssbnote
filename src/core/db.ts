import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { emptySync, pageHash, union, type SyncState } from './merge';
import { assetIdsOf, clonePage, newPage, normalizeNotebook, normalizePage, uid, type Asset, type Notebook, type Page } from './model';

interface Schema extends DBSchema {
  notebooks: { key: string; value: Notebook };
  pages: { key: string; value: Page; indexes: { notebookId: string } };
  assets: { key: string; value: Asset };
  meta: { key: string; value: unknown };
}

export const DB_VERSION = 1;
let dbPromise: Promise<IDBPDatabase<Schema>> | undefined;

export function db(): Promise<IDBPDatabase<Schema>> {
  dbPromise ??= openDB<Schema>('tour-note', DB_VERSION, {
    upgrade(d, oldVersion) {
      // 버전을 올릴 때는 아래에 `if (oldVersion < N)` 블록을 추가하고 기존 저장소는 삭제하지 않는다.
      if (oldVersion < 1) {
        d.createObjectStore('notebooks', { keyPath: 'id' });
        d.createObjectStore('pages', { keyPath: 'id' }).createIndex('notebookId', 'notebookId');
        d.createObjectStore('assets', { keyPath: 'id' });
        d.createObjectStore('meta');
      }
    },
    blocking() { dbPromise?.then((d) => d.close()); dbPromise = undefined; },
    terminated() { dbPromise = undefined; },
  });
  dbPromise.catch(() => (dbPromise = undefined));
  return dbPromise;
}

type Store = 'notebooks' | 'pages' | 'assets' | 'meta';
/** 여러 쓰기를 하나의 트랜잭션으로. 하나라도 실패하면 전체를 취소한다. */
export async function atomicWrite(ops: { store: Store; put?: unknown; delete?: string; key?: string }[]): Promise<void> {
  const tx = (await db()).transaction(['notebooks', 'pages', 'assets', 'meta'], 'readwrite', { durability: 'strict' });
  const pending: Promise<unknown>[] = [];
  try {
    for (const op of ops) {
      const store = tx.objectStore(op.store);
      // meta 저장소만 키를 따로 지정한다
      pending.push(op.delete !== undefined ? store.delete(op.delete) : store.put(op.put as never, op.key));
    }
    await Promise.all([...pending, tx.done]);
  } catch (e) {
    try { tx.abort(); } catch { /* 이미 중단됨 */ }
    await Promise.allSettled([...pending, tx.done]);
    throw e;
  }
}

export async function listNotebooks(deleted = false): Promise<Notebook[]> {
  const all = (await (await db()).getAll('notebooks')).map(normalizeNotebook);
  return all.filter((n) => !!n.deletedAt === deleted).sort((a, b) => b.openedAt - a.openedAt);
}
export async function getNotebook(id: string): Promise<Notebook | undefined> {
  const n = await (await db()).get('notebooks', id);
  return n && normalizeNotebook(n);
}
export async function putNotebook(n: Notebook): Promise<void> { await (await db()).put('notebooks', n); }

/** pageOrder 순서의 (삭제되지 않은) 페이지 */
export async function getPages(n: Notebook): Promise<Page[]> {
  const all = await (await db()).getAllFromIndex('pages', 'notebookId', n.id);
  const map = new Map(all.filter((p) => !p.deletedAt).map((p) => [p.id, normalizePage(p)]));
  const ordered = n.pageOrder.flatMap((id) => { const p = map.get(id); map.delete(id); return p ? [p] : []; });
  return [...ordered, ...map.values()]; // 순서 목록에서 빠진 페이지도 잃지 않는다
}
export async function getDeletedPages(notebookId: string): Promise<Page[]> {
  const all = await (await db()).getAllFromIndex('pages', 'notebookId', notebookId);
  return all.filter((p) => p.deletedAt).map(normalizePage).sort((a, b) => b.deletedAt! - a.deletedAt!);
}
export async function putPage(p: Page): Promise<void> { await atomicWrite([{ store: 'pages', put: p }]); }

/** 노트북과 페이지들을 하나의 트랜잭션으로 저장 (부분 저장 방지) */
export async function saveNotebookWithPages(n: Notebook, pages: Page[], assets: Asset[] = []): Promise<void> {
  await atomicWrite([
    ...assets.map((a) => ({ store: 'assets' as const, put: a })),
    ...pages.map((p) => ({ store: 'pages' as const, put: p })),
    { store: 'notebooks', put: n },
  ]);
}

/** 첫 쪽은 이름표를 붙이지 않는다(개요에 올라가지 않음). withTitle이면 노트북 이름을 큰 글씨로 넣는다. 그림은 이미지 버튼으로 넣을 수 있다 */
export async function createNotebook(n: Notebook, withTitle = false): Promise<Notebook> {
  const first = newPage(n.id, n.defaultPaper);
  if (withTitle && n.name.trim()) {
    const fontSize = Math.round(first.width / 16);
    const w = first.width * 0.8;
    const lines = Math.max(1, Math.ceil((n.name.length * fontSize * 0.9) / w));
    first.objects.push({ id: uid(), type: 'text', x: first.width * 0.1, y: first.height * 0.12, w, h: lines * fontSize * 1.35 + 6, text: n.name, fontSize, color: '#111111' });
  }
  n.pageOrder = [first.id];
  n.lastPageId = first.id;
  await saveNotebookWithPages(n, [first]);
  return n;
}

export async function duplicateNotebook(id: string, name: string): Promise<Notebook> {
  const src = (await getNotebook(id))!;
  const pages = await getPages(src);
  const now = Date.now();
  const copy: Notebook = { ...src, id: uid(), name, createdAt: now, updatedAt: now, openedAt: now };
  delete copy.lastBackupAt;
  const idMap = new Map<string, string>();
  const clones = pages.map((p) => { const c = clonePage(p, copy.id); idMap.set(p.id, c.id); return c; });
  for (const p of clones) for (const o of p.objects) if ((o.type === 'link' || o.type === 'box') && o.pageId) o.pageId = idMap.get(o.pageId) ?? o.pageId;
  if (copy.outline) copy.outline = copy.outline.map((it) => ({ ...it, pageId: idMap.get(it.pageId) ?? it.pageId }));
  copy.pageOrder = clones.map((p) => p.id);
  copy.lastPageId = (src.lastPageId && idMap.get(src.lastPageId)) || copy.pageOrder[0];
  await saveNotebookWithPages(copy, clones);
  return copy;
}

export async function copyPagesTo(pages: Page[], targetId: string): Promise<void> {
  const target = (await getNotebook(targetId))!;
  const clones = pages.map((p) => clonePage(p, targetId));
  target.pageOrder.push(...clones.map((p) => p.id));
  target.updatedAt = Date.now();
  await saveNotebookWithPages(target, clones);
}

export async function putAsset(a: Asset): Promise<void> { await atomicWrite([{ store: 'assets', put: a }]); }
export async function getAsset(id: string): Promise<Asset | undefined> { return (await db()).get('assets', id); }

export async function purgeNotebook(id: string): Promise<void> {
  const keys = await (await db()).getAllKeysFromIndex('pages', 'notebookId', id);
  await atomicWrite([...keys.map((k) => ({ store: 'pages' as const, delete: k })), { store: 'notebooks', delete: id }, { store: 'meta', delete: syncKey(id) }]);
  await collectGarbage();
}

export const syncKey = (notebookId: string) => `sync:${notebookId}`;
export async function getSync(notebookId: string): Promise<SyncState> {
  return { ...emptySync(), ...((await (await db()).get('meta', syncKey(notebookId))) as SyncState | undefined) };
}

/** 페이지 영구 삭제. 다른 기기와 병합할 때 되살아나지 않도록 삭제 기록을 함께 남긴다. */
export async function purgePage(page: Page): Promise<void> {
  const sync = await getSync(page.notebookId);
  const alive = { ...page };
  delete alive.deletedAt;
  sync.purged[page.id] = union(sync.pages[page.id], pageHash(alive), pageHash(page));
  delete sync.pages[page.id];
  delete sync.seen; // 영구 삭제는 Drive에 남은 페이지와 다시 맞춰 봐야 한다
  await atomicWrite([{ store: 'pages', delete: page.id }, { store: 'meta', put: sync, key: syncKey(page.notebookId) }]);
  await collectGarbage();
}

/** 어떤 페이지(삭제 대기 포함)도 참조하지 않는 자산 제거. 한 트랜잭션 안에서 판정과 삭제를 수행한다. */
export async function collectGarbage(): Promise<number> {
  const tx = (await db()).transaction(['pages', 'assets'], 'readwrite');
  const used = new Set<string>();
  let cursor = await tx.objectStore('pages').openCursor();
  while (cursor) { assetIdsOf(cursor.value).forEach((id) => used.add(id)); cursor = await cursor.continue(); }
  const unused = (await tx.objectStore('assets').getAllKeys()).filter((k) => !used.has(k));
  await Promise.all([...unused.map((k) => tx.objectStore('assets').delete(k)), tx.done]);
  return unused.length;
}
