import { strFromU8, strToU8, unzip, zip, type Zippable } from 'fflate';
import { atomicWrite, db, getAsset, getDeletedPages, getNotebook, getPages, getSync, listNotebooks, syncKey } from './db';
import { emptySync, mergeNotebook, recordState, type MergeResult, type NotebookData, type SyncState } from './merge';
import { SCHEMA_VERSION, assetIdsOf, normalizeNotebook, normalizePage, uid, type Asset, type Notebook, type Page } from './model';

export interface Manifest {
  app: 'tour-note';
  schemaVersion: number;
  createdAt: number;
  scope: 'all' | 'selected';
  notebooks: { id: string; name: string; file: string; crc: number }[];
  assets: { id: string; file: string; mime: string; name: string; size: number; crc: number }[];
}
export interface ParsedBackup { manifest: Manifest; notebooks: NotebookData[]; assets: Asset[] }

export class BackupError extends Error {}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const zipAsync = (files: Zippable) => new Promise<Uint8Array>((res, rej) => zip(files, (e, d) => (e ? rej(e) : res(d))));
const unzipAsync = (data: Uint8Array) => new Promise<Record<string, Uint8Array>>((res, rej) => unzip(data, (e, d) => (e ? rej(e) : res(d))));
const bytesOf = async (b: Blob) => new Uint8Array(await b.arrayBuffer());

/** ids를 생략하면 휴지통이 아닌 모든 노트북. 삭제 대기 페이지도 포함해 복구 가능성을 보존한다. */
export async function createBackup(ids?: string[]): Promise<{ blob: Blob; notebookIds: string[] }> {
  const notebooks = ids ? (await Promise.all(ids.map(getNotebook))).filter((n): n is Notebook => !!n) : await listNotebooks();
  if (!notebooks.length) throw new BackupError('백업할 노트북이 없습니다.');
  const manifest: Manifest = { app: 'tour-note', schemaVersion: SCHEMA_VERSION, createdAt: Date.now(), scope: ids ? 'selected' : 'all', notebooks: [], assets: [] };
  const files: Zippable = {};
  const assetIds = new Set<string>();
  for (const n of notebooks) {
    const pages = [...(await getPages(n)), ...(await getDeletedPages(n.id))];
    pages.forEach((p) => assetIdsOf(p).forEach((a) => assetIds.add(a)));
    // 이 시점의 상태를 계보에 남겨야 나중에 어느 쪽이 새것인지 판정할 수 있다
    const sync = recordState({ notebook: n, pages, sync: await getSync(n.id) });
    await atomicWrite([{ store: 'meta', put: sync, key: syncKey(n.id) }]);
    const data = strToU8(JSON.stringify({ notebook: n, pages, sync }));
    const file = `notebooks/${n.id}.json`;
    files[file] = [data, { level: 6 }];
    manifest.notebooks.push({ id: n.id, name: n.name, file, crc: crc32(data) });
  }
  for (const id of assetIds) {
    const a = await getAsset(id);
    if (!a) throw new BackupError(`자산이 누락되어 백업을 중단했습니다 (${id}).`);
    const data = await bytesOf(a.blob);
    const file = `assets/${id}`;
    files[file] = [data, { level: 0 }]; // PDF/JPEG는 이미 압축되어 있다
    manifest.assets.push({ id, file, mime: a.mime, name: a.name, size: data.length, crc: crc32(data) });
  }
  files['manifest.json'] = [strToU8(JSON.stringify(manifest, null, 1)), { level: 6 }];
  const out = await zipAsync(files);
  return { blob: new Blob([out as BlobPart], { type: 'application/zip' }), notebookIds: notebooks.map((n) => n.id) };
}

function fail(msg: string): never { throw new BackupError(msg); }
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function validatePage(p: Page, notebookId: string, assets: Set<string>): void {
  if (!p || typeof p.id !== 'string' || p.notebookId !== notebookId) fail('페이지 정보가 올바르지 않습니다.');
  if (!isNum(p.width) || !isNum(p.height) || p.width <= 0 || p.height <= 0) fail('페이지 크기가 올바르지 않습니다.');
  if (!Array.isArray(p.strokes) || !Array.isArray(p.objects)) fail('페이지 데이터가 올바르지 않습니다.');
  for (const s of p.strokes) if (!s || !Array.isArray(s.points) || s.points.length % 3 || !s.points.every(isNum) || !isNum(s.size)) fail('필기 데이터가 손상되었습니다.');
  for (const o of p.objects) {
    if (!o || !['text', 'image', 'link', 'box'].includes(o.type) || ![o.x, o.y, o.w, o.h].every(isNum)) fail('객체 데이터가 손상되었습니다.');
    if (o.type === 'text' && (typeof o.text !== 'string' || !isNum(o.fontSize))) fail('텍스트 데이터가 손상되었습니다.');
    if (o.type === 'box' && (!isNum(o.lineWidth) || o.lineWidth <= 0 || ![o.color, o.textColor ?? o.color].every((c) => /^#[0-9a-f]{6}$/i.test(c))
      || ![undefined, 'white', 'tint'].includes(o.fill) || ![o.text, o.pageId].every((v) => v === undefined || typeof v === 'string')
      || (o.fontSize !== undefined && !(isNum(o.fontSize) && o.fontSize > 0)) || (!!o.text && !o.fontSize))) fail('도형 데이터가 손상되었습니다.');
    if (o.type === 'link' && o.url && !/^(https?|mailto):/i.test(o.url)) fail('허용되지 않는 링크 주소가 있습니다.');
  }
  for (const a of assetIdsOf(p)) if (!assets.has(a)) fail('이미지 또는 PDF 자산이 백업에 없습니다.');
}

/** 외부에서 온 노트북 데이터(백업 파일, Drive) 검증 */
export function validateNotebook(raw: unknown, id: string, assets: Set<string>): NotebookData {
  const data = raw as { notebook: Notebook; pages: Page[]; sync?: SyncState };
  if (data?.notebook?.id !== id || !Array.isArray(data.pages)) fail('노트북 데이터가 올바르지 않습니다.');
  data.pages.forEach((p) => validatePage(p, id, assets));
  const sync = { ...emptySync(), ...data.sync };
  const isList = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === 'string');
  if (![sync.order, sync.meta, ...Object.values(sync.pages ?? {}), ...Object.values(sync.purged ?? {})].every(isList)) fail('병합 기록이 손상되었습니다.');
  return { notebook: normalizeNotebook(data.notebook), pages: data.pages.map(normalizePage), sync };
}

/** 파일 전체를 검증한다. 이 단계에서는 저장소를 전혀 변경하지 않는다. */
export async function parseBackup(file: Blob): Promise<ParsedBackup> {
  let entries: Record<string, Uint8Array>;
  try { entries = await unzipAsync(await bytesOf(file)); }
  catch { fail('ZIP 파일을 읽을 수 없습니다. 손상되었거나 백업 파일이 아닙니다.'); }
  const entry = (name: string): Uint8Array => entries[name] ?? fail(`백업에 ${name} 파일이 없습니다.`);
  const json = (name: string) => {
    const d = entry(name);
    try { return JSON.parse(strFromU8(d)); } catch { return fail(`${name} 내용이 손상되었습니다.`); }
  };
  const manifest = json('manifest.json') as Manifest;
  if (manifest?.app !== 'tour-note') fail('SSBNOTE 백업 파일이 아닙니다.');
  if (!isNum(manifest.schemaVersion) || manifest.schemaVersion > SCHEMA_VERSION) fail('더 새로운 버전의 앱에서 만든 백업입니다. 앱을 업데이트하세요.');
  if (!Array.isArray(manifest.notebooks) || !Array.isArray(manifest.assets) || !manifest.notebooks.length) fail('백업 목록이 올바르지 않습니다.');
  const assets: Asset[] = manifest.assets.map((m) => {
    const d = entry(m.file);
    if (d.length !== m.size || crc32(d) !== m.crc) fail('자산 파일의 무결성 검사에 실패했습니다.');
    return { id: m.id, mime: m.mime, name: m.name, size: m.size, blob: new Blob([d as BlobPart], { type: m.mime }) };
  });
  const assetSet = new Set(assets.map((a) => a.id));
  const notebooks = manifest.notebooks.map((m) => {
    if (crc32(entry(m.file)) !== m.crc) fail('노트북 데이터의 무결성 검사에 실패했습니다.');
    return validateNotebook(json(m.file), m.id, assetSet);
  });
  return { manifest, notebooks, assets };
}

type Ops = Parameters<typeof atomicWrite>[0];

/** 필요한 자산 쓰기 작업과, 페이지의 자산 ID를 바꿔 주는 함수 */
async function prepareAssets(assets: Asset[]) {
  const d = await db();
  const map = new Map<string, string>();
  const ops: Ops = [];
  for (const a of assets) {
    const existing = await d.get('assets', a.id);
    // 같은 ID의 자산이 다른 내용이면 새 ID를 부여해 기존 자산을 보호한다.
    const clash = !!existing && (existing.size !== a.size || crc32(await bytesOf(existing.blob)) !== crc32(await bytesOf(a.blob)));
    const id = clash ? uid() : a.id;
    map.set(a.id, id);
    if (!existing || clash) ops.push({ store: 'assets', put: { ...a, id } });
  }
  const remap = (pages: Page[]) => {
    const copy = structuredClone(pages);
    for (const p of copy) {
      if (p.pdf) p.pdf.assetId = map.get(p.pdf.assetId)!;
      for (const o of p.objects) if (o.type === 'image') o.assetId = map.get(o.assetId)!;
    }
    return copy;
  };
  return { ops, remap };
}

async function assertOwnPages(notebookId: string, pages: Page[]) {
  const d = await db();
  for (const p of pages) {
    const other = await d.get('pages', p.id);
    if (other && other.notebookId !== notebookId) fail('페이지 ID가 다른 노트북과 충돌합니다. "새 노트북으로 가져오기"를 사용하세요.');
  }
}

export interface MergePlan { results: MergeResult[]; added: string[]; ops: Ops }

/** 저장소를 바꾸지 않고 병합 결과를 계산한다. 없는 노트북은 그대로 추가한다. */
export async function planMerge(parsed: ParsedBackup): Promise<MergePlan> {
  const { ops, remap } = await prepareAssets(parsed.assets);
  const results: MergeResult[] = [];
  const added: string[] = [];
  for (const item of parsed.notebooks) {
    const incoming: NotebookData = { ...item, pages: remap(item.pages) };
    const id = incoming.notebook.id;
    const existing = await getNotebook(id);
    let data: NotebookData = incoming;
    if (existing) {
      const pages = [...(await getPages(existing)), ...(await getDeletedPages(id))];
      const merged = mergeNotebook({ notebook: existing, pages, sync: await getSync(id) }, incoming);
      results.push(merged);
      data = merged;
    } else {
      added.push(incoming.notebook.name);
      data = { ...incoming, notebook: { ...incoming.notebook, openedAt: Date.now() } };
      delete data.notebook.deletedAt;
    }
    await assertOwnPages(id, data.pages);
    ops.push(...data.pages.map((p) => ({ store: 'pages' as const, put: p })), { store: 'notebooks', put: data.notebook }, { store: 'meta', put: data.sync, key: syncKey(id) });
  }
  return { results, added, ops };
}
export const applyMerge = (plan: MergePlan) => atomicWrite(plan.ops);

/**
 * new: 모든 ID를 새로 발급해 별도 노트북으로 추가.
 * overwrite: 같은 ID의 노트북을 교체. 없으면 ID를 유지한 채 추가(기기 간 왕복에 필요).
 * 전체를 하나의 트랜잭션으로 기록하므로 중간에 실패하면 기존 데이터가 그대로 남는다.
 */
export async function restoreBackup(parsed: ParsedBackup, mode: 'new' | 'overwrite'): Promise<string[]> {
  const d = await db();
  const { ops, remap } = await prepareAssets(parsed.assets);
  const restored: string[] = [];
  for (const { notebook, pages, sync } of parsed.notebooks) {
    const n = structuredClone(notebook);
    const ps = remap(pages);
    if (mode === 'new') {
      const exists = await d.get('notebooks', n.id);
      n.id = uid();
      if (exists) n.name = `${n.name} (복원)`;
      const ids = new Map(ps.map((p) => [p.id, uid()]));
      for (const p of ps) {
        p.id = ids.get(p.id)!;
        p.notebookId = n.id;
        for (const o of p.objects) if ((o.type === 'link' || o.type === 'box') && o.pageId) o.pageId = ids.get(o.pageId) ?? o.pageId;
      }
      if (n.outline) n.outline = n.outline.map((it) => ({ ...it, pageId: ids.get(it.pageId) ?? it.pageId }));
      n.pageOrder = n.pageOrder.flatMap((i) => ids.get(i) ?? []);
      n.lastPageId = n.lastPageId ? ids.get(n.lastPageId) : undefined;
    } else {
      for (const key of await d.getAllKeysFromIndex('pages', 'notebookId', n.id)) ops.push({ store: 'pages', delete: key });
      await assertOwnPages(n.id, ps);
      ops.push({ store: 'meta', put: sync, key: syncKey(n.id) });
    }
    delete n.deletedAt;
    n.openedAt = Date.now();
    ops.push(...ps.map((p) => ({ store: 'pages' as const, put: p })), { store: 'notebooks', put: n });
    restored.push(n.id);
  }
  await atomicWrite(ops);
  return restored;
}
