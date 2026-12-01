/**
 * Apps Script 중계를 통한 수동 동기화. 병합 판정은 파일 백업과 같은 core/merge를 사용한다.
 * 자산(PDF·사진)은 내용이 바뀌지 않으므로 한 번만 올리고, 상태(JSON)만 매번 보낸다.
 */
import { applyMerge, crc32, planMerge, validateNotebook, type MergePlan } from './backup';
import { atomicWrite, getAsset, getDeletedPages, getNotebook, getPages, getSync, syncKey } from './db';
import { hashText, liveOrder, metaHash, pageHash, recordState, type NotebookData } from './merge';
import { SCHEMA_VERSION, assetIdsOf, type Asset } from './model';

export const CHUNK = 4 * 1024 * 1024;

export interface BlobRef { key: string; parts: number; size: number; crc: number }
export interface AssetRef extends BlobRef { id: string; mime: string; name: string }
export interface RemoteIndex {
  id: string; name: string; rev: number; pages: number; updatedAt: string;
  schemaVersion: number; contentHash: string; state: BlobRef; assets: AssetRef[];
}
export type RemoteSummary = Pick<RemoteIndex, 'id' | 'name' | 'rev' | 'pages' | 'updatedAt'>;
export type Call = (action: string, payload?: Record<string, unknown>) => Promise<any>;
export type Progress = (message: string, done: number, total: number) => void;
export class SyncError extends Error {}

export function checkUrl(url: string): string {
  const s = url.trim();
  if (!/^https:\/\/script\.google\.com\/(a\/[^/]+\/)?macros\/s\/[\w-]+\/exec$/.test(s)) throw new SyncError('주소는 https://script.google.com/macros/s/…/exec 형식이어야 합니다.');
  return s;
}

export function httpCall(url: string, secret: string, fetcher: typeof fetch = (...a) => fetch(...a)): Call {
  const endpoint = checkUrl(url);
  return async (action, payload = {}) => {
    // 같은 조각을 다시 보내거나 받는 것은 안전하므로 통신 오류 시 재시도한다. commit은 한 번만.
    const attempts = action === 'commit' ? 1 : 3;
    for (let i = 1; ; i++) {
      let body: { ok?: boolean; error?: string };
      try {
        // text/plain: Apps Script가 처리하지 못하는 CORS 사전 요청을 피한다
        const res = await fetcher(endpoint, { method: 'POST', redirect: 'follow', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ ...payload, action, secret }), signal: AbortSignal.timeout(120000), referrerPolicy: 'no-referrer' });
        const text = await res.text();
        try { body = JSON.parse(text); }
        catch { throw new SyncError('스크립트가 올바른 응답을 주지 않았습니다. 배포의 액세스 권한이 "모든 사용자"인지, 주소가 /exec로 끝나는지 확인하세요.'); }
      } catch (e) {
        if (i < attempts && !(e instanceof SyncError)) { await new Promise((r) => setTimeout(r, 800 * i)); continue; }
        if (e instanceof SyncError) throw e;
        throw new SyncError('Google Drive에 연결하지 못했습니다. 인터넷 연결을 확인하고 다시 시도하세요.');
      }
      if (!body.ok) throw new SyncError(body.error || '동기화 요청이 실패했습니다.');
      return body;
    }
  };
}

function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
const fromBase64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const partsOf = (size: number) => Math.max(1, Math.ceil(size / CHUNK));
const slice = (data: Uint8Array, i: number) => data.subarray(i * CHUNK, (i + 1) * CHUNK);
const bytesOf = async (b: Blob) => new Uint8Array(await b.arrayBuffer());

async function download(call: Call, ref: BlobRef, tick: () => void): Promise<Uint8Array> {
  const out = new Uint8Array(ref.size);
  for (let i = 0; i < ref.parts; i++) {
    const part = fromBase64((await call('get', { key: ref.key, part: i })).data);
    if (i * CHUNK + part.length > ref.size) throw new SyncError('받은 파일의 크기가 맞지 않습니다.');
    out.set(part, i * CHUNK);
    tick();
  }
  if (crc32(out) !== ref.crc) throw new SyncError('받은 파일의 무결성 검사에 실패했습니다. 다시 시도하세요.');
  return out;
}
async function upload(call: Call, ref: BlobRef, data: Uint8Array, tick: () => void): Promise<void> {
  const parts = Array.from({ length: ref.parts }, (_, part) => ({ key: ref.key, part, size: slice(data, part).length }));
  const missing: typeof parts = (await call('has', { parts })).missing;
  for (const p of missing) { await call('put', { key: p.key, part: p.part, data: toBase64(slice(data, p.part)) }); tick(); }
}

async function localData(id: string): Promise<NotebookData | undefined> {
  const notebook = await getNotebook(id);
  if (!notebook) return undefined;
  const pages = [...(await getPages(notebook)), ...(await getDeletedPages(id))];
  return { notebook, pages, sync: await getSync(id) };
}
/** 기기마다 다른 값(마지막 페이지 등)을 뺀 내용의 지문 */
export function contentHash(d: NotebookData): string {
  return hashText(JSON.stringify([
    metaHash(d.notebook), liveOrder(d.notebook, d.pages),
    d.pages.map((p) => `${p.id}:${pageHash(p)}`).sort(), Object.keys(d.sync.purged).sort(),
  ]));
}

async function fetchRemote(call: Call, index: RemoteIndex, progress: Progress) {
  if (index.schemaVersion > SCHEMA_VERSION) throw new SyncError('더 새로운 버전의 앱에서 보낸 자료입니다. 앱을 업데이트하세요.');
  const need: AssetRef[] = [];
  const assets: Asset[] = [];
  for (const ref of index.assets) {
    const local = await getAsset(ref.id);
    if (local && local.size === ref.size && crc32(await bytesOf(local.blob)) === ref.crc) assets.push(local);
    else need.push(ref);
  }
  const total = index.state.parts + need.reduce((n, a) => n + a.parts, 0);
  let done = 0;
  const tick = () => progress('받는 중', ++done, total);
  progress('받는 중', 0, total);
  const state = await download(call, index.state, tick);
  for (const ref of need) {
    const data = await download(call, ref, tick);
    assets.push({ id: ref.id, mime: ref.mime, name: ref.name, size: ref.size, blob: new Blob([data as BlobPart], { type: ref.mime }) });
  }
  let raw: unknown;
  try { raw = JSON.parse(new TextDecoder().decode(state)); } catch { throw new SyncError('받은 노트 데이터가 손상되었습니다.'); }
  const data = validateNotebook(raw, index.id, new Set(assets.map((a) => a.id)));
  return { manifest: { app: 'tour-note' as const, schemaVersion: index.schemaVersion, createdAt: Date.parse(index.updatedAt), scope: 'selected' as const, notebooks: [], assets: [] }, notebooks: [data], assets };
}

/** 적용해도 되면 true. 바뀌는 내용이 없으면 호출되지 않는다. */
export type Confirm = (plan: MergePlan) => Promise<boolean>;
const hasChanges = (plan: MergePlan) => plan.added.length > 0 || plan.results.some((r) => r.notes.length > 0 || r.changes.some((c) => c.kind !== 'kept'));

export type PullResult = 'none' | 'applied' | 'unchanged' | 'cancelled';
async function pull(call: Call, id: string, confirm: Confirm, progress: Progress): Promise<{ result: PullResult; index: RemoteIndex | null }> {
  const index: RemoteIndex | null = (await call('head', { id })).index;
  if (!index) return { result: 'none', index };
  const local = await localData(id);
  if (local && contentHash(local) === index.contentHash) return { result: 'unchanged', index };
  const plan = await planMerge(await fetchRemote(call, index, progress));
  const changed = hasChanges(plan);
  if (changed && !(await confirm(plan))) return { result: 'cancelled', index };
  await applyMerge(plan);
  return { result: changed ? 'applied' : 'unchanged', index };
}

/** 받기: Drive의 내용을 이 기기에 병합한다. 호출자는 노트북 잠금을 잡고 있어야 한다. */
export async function receive(call: Call, id: string, confirm: Confirm, progress: Progress = () => {}): Promise<PullResult> {
  return (await pull(call, id, confirm, progress)).result;
}

export type SendResult = 'sent' | 'unchanged' | 'cancelled';
/** 보내기: 먼저 받아 병합한 뒤 올린다. 그 사이 다른 기기가 보냈으면 처음부터 다시 한다. */
export async function send(call: Call, id: string, confirm: Confirm, progress: Progress = () => {}): Promise<SendResult> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const { result, index } = await pull(call, id, confirm, progress);
    if (result === 'cancelled') return 'cancelled';
    const data = await localData(id);
    if (!data) throw new SyncError('보낼 노트북이 없습니다.');
    const hash = contentHash(data);
    if (index && index.contentHash === hash) return 'unchanged';
    const sync = recordState(data);
    await atomicWrite([{ store: 'meta', put: sync, key: syncKey(id) }]);
    const notebook = { ...data.notebook };
    delete notebook.lastBackupAt;
    const state = new TextEncoder().encode(JSON.stringify({ notebook, pages: data.pages, sync }));
    const stateCrc = crc32(state);
    const stateRef: BlobRef = { key: `s-${id}-${stateCrc.toString(36)}-${state.length}`, parts: partsOf(state.length), size: state.length, crc: stateCrc };
    const uploads: [BlobRef, () => Promise<Uint8Array>][] = [];
    const assets: AssetRef[] = [];
    for (const assetId of new Set(data.pages.flatMap(assetIdsOf))) {
      const known = index?.assets.find((a) => a.id === assetId);
      if (known) { assets.push(known); continue; } // 자산은 불변
      const a = await getAsset(assetId);
      if (!a) throw new SyncError('이미지 또는 PDF 자산이 없어 보내기를 중단했습니다.');
      const bytes = await bytesOf(a.blob);
      const crc = crc32(bytes);
      const ref: AssetRef = { id: assetId, mime: a.mime, name: a.name, key: `a-${assetId}-${crc.toString(36)}`, parts: partsOf(bytes.length), size: bytes.length, crc };
      assets.push(ref);
      uploads.push([ref, () => bytesOf(a.blob)]);
    }
    uploads.push([stateRef, async () => state]);
    const total = uploads.reduce((n, [r]) => n + r.parts, 0);
    let done = 0;
    progress('보내는 중', 0, total);
    for (const [ref, load] of uploads) await upload(call, ref, await load(), () => progress('보내는 중', ++done, total));
    const next = { name: notebook.name, pages: liveOrder(notebook, data.pages).length, schemaVersion: SCHEMA_VERSION, contentHash: hash, state: stateRef, assets };
    const committed = await call('commit', { id, baseRev: index?.rev ?? 0, index: next });
    if (!committed.conflict) return 'sent';
  }
  throw new SyncError('다른 기기가 계속 보내는 중이라 완료하지 못했습니다. 잠시 후 다시 시도하세요.');
}
