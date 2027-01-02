import 'fake-indexeddb/auto';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { beforeEach, describe, expect, it } from 'vitest';
import { createBackup, parseBackup, restoreBackup } from '../src/core/backup';
import { atomicWrite, collectGarbage, copyPagesTo, createNotebook, db, duplicateNotebook, getAsset, getNotebook, getPages, listNotebooks, purgeNotebook, putAsset, putPage } from '../src/core/db';
import { newNotebook, uid } from '../src/core/model';

async function seed(name: string) {
  const n = await createNotebook(newNotebook(name));
  const [page] = await getPages(n);
  const asset = { id: uid(), mime: 'image/png', name: 'a.png', size: 4, blob: new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/png' }) };
  await putAsset(asset);
  page.objects = [
    { id: uid(), type: 'image', assetId: asset.id, x: 1, y: 2, w: 3, h: 4 },
    { id: uid(), type: 'text', x: 0, y: 0, w: 100, h: 20, text: `${name} 한글 日本語`, fontSize: 14, color: '#111111' },
    { id: uid(), type: 'link', x: 0, y: 40, w: 100, h: 20, label: '자기 링크', pageId: page.id },
  ];
  page.strokes = [{ id: uid(), tool: 'pen', color: '#111111', size: 2, pressure: true, points: [1, 1, 0.5, 9, 9, 0.7] }];
  await putPage(page);
  return { n, page, asset };
}

beforeEach(async () => {
  const d = await db();
  for (const s of ['notebooks', 'pages', 'assets', 'meta'] as const) await d.clear(s);
});

describe('저장소', () => {
  it('노트북 데이터가 섞이지 않고, 복제본은 독립적이다', async () => {
    const a = await seed('A');
    const b = await seed('B');
    const copy = await duplicateNotebook(a.n.id, 'A2');
    const [cp] = await getPages(copy);
    expect(cp.id).not.toBe(a.page.id);
    expect(cp.objects.find((o) => o.type === 'link')).toMatchObject({ pageId: cp.id });
    cp.strokes = [];
    await putPage(cp);
    expect((await getPages(a.n))[0].strokes).toHaveLength(1);
    expect((await getPages(b.n)).every((p) => p.notebookId === b.n.id)).toBe(true);
  });
  it('복제본과 새 노트로 가져온 백업의 개요는 새 페이지를 가리킨다', async () => {
    const a = await seed('A');
    a.n.outline = [{ id: 'o1', title: '개요', pageId: a.page.id }];
    await atomicWrite([{ store: 'notebooks', put: a.n }]);
    const copy = await duplicateNotebook(a.n.id, 'A2');
    expect(copy.outline?.[0].pageId).toBe((await getPages(copy))[0].id);
    const { blob } = await createBackup([a.n.id]);
    await restoreBackup(await parseBackup(blob), 'new');
    const restored = (await listNotebooks()).find((n) => n.name === 'A (복원)')!;
    expect(restored.outline?.[0].pageId).toBe((await getPages(restored))[0].id);
    expect((await getNotebook(a.n.id))!.outline?.[0].pageId).toBe(a.page.id);
  });
  it('다른 노트북으로 페이지 복사', async () => {
    const a = await seed('A'); const b = await seed('B');
    await copyPagesTo([a.page], b.n.id);
    const pages = await getPages((await getNotebook(b.n.id))!);
    expect(pages).toHaveLength(2);
    expect(pages[1].objects).toHaveLength(3);
    expect(pages[1].strokes).toHaveLength(1);
  });
  it('원자적 쓰기: 하나가 실패하면 전부 취소', async () => {
    const a = await seed('A');
    await expect(atomicWrite([
      { store: 'pages', delete: a.page.id },
      { store: 'pages', put: { noId: true, bad: () => 0 } },
    ])).rejects.toBeTruthy();
    expect(await getPages(a.n)).toHaveLength(1);
  });
  it('자산은 참조가 남아 있으면 지우지 않는다', async () => {
    const a = await seed('A');
    const copy = await duplicateNotebook(a.n.id, 'A2');
    await purgeNotebook(a.n.id);
    expect(await getAsset(a.asset.id)).toBeTruthy();
    await purgeNotebook(copy.id);
    expect(await getAsset(a.asset.id)).toBeUndefined();
    expect(await collectGarbage()).toBe(0);
  });
});

describe('백업·복원', () => {
  it('빈 저장소(다른 브라우저)로 전체 복원하면 모든 객체를 편집 가능한 형태로 되살린다', async () => {
    const a = await seed('A'); await seed('B');
    const { blob } = await createBackup();
    const d = await db();
    for (const s of ['notebooks', 'pages', 'assets'] as const) await d.clear(s);
    await restoreBackup(await parseBackup(blob), 'overwrite');
    expect(await listNotebooks()).toHaveLength(2);
    const [p] = await getPages((await getNotebook(a.n.id))!);
    expect(p.objects).toEqual(a.page.objects);
    expect(p.strokes).toEqual(a.page.strokes);
    expect(new Uint8Array(await (await getAsset(a.asset.id))!.blob.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
  });
  it('새 노트북으로 가져오면 ID가 겹치지 않고 내부 링크가 유지된다', async () => {
    const a = await seed('A');
    const { blob } = await createBackup([a.n.id]);
    const [id] = await restoreBackup(await parseBackup(blob), 'new');
    expect(id).not.toBe(a.n.id);
    const n = (await getNotebook(id))!;
    expect(n.name).toContain('복원');
    const [p] = await getPages(n);
    expect(p.id).not.toBe(a.page.id);
    expect(p.objects.find((o) => o.type === 'link')).toMatchObject({ pageId: p.id });
    expect(await listNotebooks()).toHaveLength(2);
  });
  it('덮어쓰기는 백업 시점으로 되돌린다', async () => {
    const a = await seed('A');
    const { blob } = await createBackup([a.n.id]);
    await putPage({ ...a.page, strokes: [], title: '바뀜' });
    await restoreBackup(await parseBackup(blob), 'overwrite');
    const [p] = await getPages((await getNotebook(a.n.id))!);
    expect(p.strokes).toHaveLength(1);
    expect(await listNotebooks()).toHaveLength(1);
  });
  it('같은 ID의 다른 자산이 있으면 기존 자산을 덮어쓰지 않는다', async () => {
    const a = await seed('A');
    const { blob } = await createBackup([a.n.id]);
    await putAsset({ ...a.asset, blob: new Blob([new Uint8Array([9, 9, 9, 9])]) });
    const [id] = await restoreBackup(await parseBackup(blob), 'new');
    const [p] = await getPages((await getNotebook(id))!);
    const img = p.objects.find((o) => o.type === 'image') as { assetId: string };
    expect(img.assetId).not.toBe(a.asset.id);
    expect(new Uint8Array(await (await getAsset(a.asset.id))!.blob.arrayBuffer())[0]).toBe(9);
  });
  it('손상된 백업은 거부하고 기존 데이터를 바꾸지 않는다', async () => {
    const a = await seed('A');
    const { blob } = await createBackup();
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const files = unzipSync(bytes);
    const nbFile = Object.keys(files).find((f) => f.startsWith('notebooks/'))!;
    const assetFile = Object.keys(files).find((f) => f.startsWith('assets/'))!;
    const variants: Blob[] = [
      new Blob([bytes.slice(0, bytes.length / 2)]),
      new Blob(['not a zip']),
      new Blob([zipSync({ ...files, [assetFile]: new Uint8Array([4, 3, 2, 1]) }) as BlobPart]),
      new Blob([zipSync({ ...files, [nbFile]: strToU8(strFromU8(files[nbFile]).replace('"A"', '"X"')) }) as BlobPart]),
      new Blob([zipSync({ 'manifest.json': strToU8(JSON.stringify({ ...JSON.parse(strFromU8(files['manifest.json'])), schemaVersion: 99 })) }) as BlobPart]),
      new Blob([zipSync({ 'manifest.json': files['manifest.json'] }) as BlobPart]),
    ];
    for (const v of variants) await expect(parseBackup(v)).rejects.toThrow();
    expect(await listNotebooks()).toHaveLength(1);
    expect((await getPages(a.n))[0].strokes).toHaveLength(1);
  });
});
