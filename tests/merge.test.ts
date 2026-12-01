import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { applyMerge, createBackup, parseBackup, planMerge, restoreBackup } from '../src/core/backup';
import { createNotebook, db, getDeletedPages, getNotebook, getPages, listNotebooks, purgePage, putNotebook, putPage, saveNotebookWithPages } from '../src/core/db';
import { newNotebook, newPage, uid, type Page, type Stroke } from '../src/core/model';

const STORES = ['notebooks', 'pages', 'assets', 'meta'] as const;
type Dump = Record<(typeof STORES)[number], [IDBValidKey, unknown][]>;
const empty = (): Dump => ({ notebooks: [], pages: [], assets: [], meta: [] });

/** 한 저장소를 두 기기처럼 번갈아 사용한다 */
const devices: Record<string, Dump> = {};
let current = 'A';
async function use(name: string) {
  const d = await db();
  const dump = empty();
  for (const s of STORES) {
    const keys = await d.getAllKeys(s);
    for (const k of keys) dump[s].push([k, await d.get(s, k as string)]);
    await d.clear(s);
  }
  devices[current] = dump;
  for (const s of STORES) for (const [k, v] of (devices[name] ?? empty())[s]) await d.put(s, v as never, s === 'meta' ? (k as string) : undefined);
  current = name;
}
beforeEach(async () => {
  const d = await db();
  for (const s of STORES) await d.clear(s);
  for (const k of Object.keys(devices)) delete devices[k];
  current = 'A';
});

const stroke = (y: number): Stroke => ({ id: uid(), tool: 'pen', color: '#111111', size: 2, pressure: false, points: [0, y, 0.5, 10, y, 0.5] });
let id = '';
const pages = async () => getPages((await getNotebook(id))!);
const titles = async () => (await pages()).map((p) => p.title);
async function edit(title: string, change: (p: Page) => void) {
  const p = (await pages()).find((x) => x.title === title)!;
  change(p);
  await putPage(p);
}
const write = (title: string) => edit(title, (p) => p.strokes.push(stroke(p.strokes.length)));
const count = async (title: string) => (await pages()).find((p) => p.title === title)!.strokes.length;
async function add(title: string, at?: number) {
  const n = (await getNotebook(id))!;
  const p = newPage(id, n.defaultPaper, title);
  n.pageOrder.splice(at ?? n.pageOrder.length, 0, p.id);
  await saveNotebookWithPages(n, [p]);
}
async function remove(title: string) {
  const n = (await getNotebook(id))!;
  const p = (await pages()).find((x) => x.title === title)!;
  p.deletedAt = Date.now();
  n.pageOrder = n.pageOrder.filter((x) => x !== p.id);
  await saveNotebookWithPages(n, [p]);
}
const send = async () => (await createBackup([id])).blob;
async function merge(blob: Blob) {
  const plan = await planMerge(await parseBackup(blob));
  await applyMerge(plan);
  return plan.results[0];
}
/** A에 3쪽 노트북을 만들고 B에 처음 전달 */
async function setup() {
  const n = await createNotebook(newNotebook('N'));
  id = n.id;
  await add('둘'); await add('셋');
  const file = await send();
  await use('B');
  await restoreBackup(await parseBackup(file), 'overwrite');
}

describe('기기 간 병합', () => {
  it('상대만 수정: 그대로 반영하고 충돌이 없다. 여러 번 왕복해도 같다', async () => {
    await setup();
    for (let round = 0; round < 3; round++) {
      await write('둘'); await write('둘');
      let file = await send();
      await use('A');
      const r = await merge(file);
      expect(r.changes.map((c) => c.kind)).toEqual(['updated']);
      await write('셋');
      file = await send();
      await use('B');
      expect((await merge(file)).changes.map((c) => c.kind)).toEqual(['updated']);
    }
    expect([await count('둘'), await count('셋'), (await pages()).length]).toEqual([6, 3, 3]);
    expect(await listNotebooks()).toHaveLength(1);
  });
  it('내 쪽만 수정한 페이지는 오래된 파일이 덮지 않는다', async () => {
    await setup();
    const old = await send();
    await use('A');
    await write('둘');
    const r = await merge(old);
    expect(r.changes.map((c) => c.kind)).toEqual(['kept']);
    expect(await count('둘')).toBe(1);
  });
  it('서로 다른 페이지를 수정하면 둘 다 반영', async () => {
    await setup();
    await write('둘');
    const file = await send();
    await use('A');
    await write('셋');
    await merge(file);
    expect([await count('둘'), await count('셋'), (await pages()).length]).toEqual([1, 1, 3]);
  });
  it('같은 페이지를 양쪽에서 수정하면 둘 다 보존하고, 재병합·되돌려 보내기에도 사본이 늘지 않는다', async () => {
    await setup();
    await write('둘'); await write('둘');
    const fromB = await send();
    await use('A');
    await write('둘');
    expect((await merge(fromB)).changes.map((c) => c.kind)).toEqual(['conflict']);
    expect(await titles()).toEqual(['표지', '둘', '둘 (충돌 사본)', '셋']);
    expect([await count('둘'), await count('둘 (충돌 사본)')]).toEqual([1, 2]);
    await merge(fromB);
    expect(await titles()).toHaveLength(4);
    const fromA = await send();
    await use('B');
    await merge(fromA);
    expect(await titles()).toEqual(['표지', '둘', '둘 (충돌 사본)', '셋']);
    expect([await count('둘'), await count('둘 (충돌 사본)')]).toEqual([1, 2]);
    await use('A');
    expect((await merge(await (async () => { await use('B'); const f = await send(); await use('A'); return f; })())).changes.filter((c) => c.kind !== 'kept')).toEqual([]);
  });
  it('양쪽에서 페이지를 추가하고 한쪽에서 순서를 바꾼다', async () => {
    await setup();
    await add('B추가', 1);
    const file = await send();
    await use('A');
    await add('A추가');
    await merge(file);
    expect(await titles()).toEqual(['표지', 'B추가', '둘', '셋', 'A추가']);
    const back = await send();
    await use('B');
    await merge(back);
    expect(await titles()).toEqual(['표지', 'B추가', '둘', '셋', 'A추가']);
    const n = (await getNotebook(id))!;
    n.pageOrder.reverse(); n.name = '새 이름';
    await putNotebook(n);
    const reordered = await send();
    await use('A');
    await merge(reordered);
    expect(await titles()).toEqual(['A추가', '셋', '둘', 'B추가', '표지']);
    expect((await getNotebook(id))!.name).toBe('새 이름');
  });
  it('삭제는 전달되고 복구할 수 있다', async () => {
    await setup();
    await remove('둘');
    const file = await send();
    await use('A');
    expect((await merge(file)).changes.map((c) => c.kind)).toEqual(['deleted']);
    expect(await titles()).toEqual(['표지', '셋']);
    expect(await getDeletedPages(id)).toHaveLength(1);
  });
  it('삭제와 수정이 충돌하면 수정본을 남긴다(양방향)', async () => {
    await setup();
    await remove('둘');
    await write('셋');
    const file = await send();
    await use('A');
    await write('둘');
    await remove('셋');
    await merge(file);
    expect(await titles()).toEqual(['표지', '둘', '셋']);
    expect([await count('둘'), await count('셋')]).toEqual([1, 1]);
  });
  it('영구 삭제한 페이지는 목록에 되살아나지 않고, 상대에게는 휴지통으로 전달된다', async () => {
    await setup();
    const old = await send();
    await remove('둘');
    await purgePage((await getDeletedPages(id))[0]);
    await merge(old);
    expect(await titles()).toEqual(['표지', '셋']);
    expect(await getDeletedPages(id)).toHaveLength(1);
    await purgePage((await getDeletedPages(id))[0]);
    const purged = await send();
    await use('A');
    await merge(purged);
    expect(await titles()).toEqual(['표지', '셋']);
    expect(await getDeletedPages(id)).toHaveLength(1);
  });
  it('상대가 영구 삭제했어도 내가 수정한 페이지는 남긴다', async () => {
    await setup();
    await remove('둘');
    await purgePage((await getDeletedPages(id))[0]);
    const file = await send();
    await use('A');
    await write('둘');
    await merge(file);
    expect(await titles()).toContain('둘');
  });
  it('병합 기록이 없는 파일(이전 버전)은 다른 내용을 충돌 사본으로 보존한다', async () => {
    await setup();
    await write('둘');
    const file = await send();
    await use('A');
    await (await db()).clear('meta');
    const parsed = await parseBackup(file);
    parsed.notebooks[0].sync = { pages: {}, order: [], meta: [], purged: {} };
    await applyMerge(await planMerge(parsed));
    expect(await titles()).toEqual(['표지', '둘', '둘 (충돌 사본)', '셋']);
  });
  it('미리 보기(planMerge)만으로는 저장소가 바뀌지 않는다', async () => {
    await setup();
    await write('둘');
    const file = await send();
    await use('A');
    await planMerge(await parseBackup(file));
    expect(await count('둘')).toBe(0);
  });
});
