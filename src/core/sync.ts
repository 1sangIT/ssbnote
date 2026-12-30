/**
 * Apps Script 중계를 통한 수동 동기화. 병합 판정은 파일 백업과 같은 core/merge를 사용한다.
 * 자산(PDF·사진)은 내용이 바뀌지 않으므로 한 번만 올리고, 상태(JSON)만 매번 보낸다.
 */
import { applyMerge, crc32, planMerge, validateNotebook, type MergePlan } from './backup';
import { atomicWrite, getAsset, getDeletedPages, getNotebook, getPages, getSync, syncKey } from './db';
import { hashText, liveOrder, metaHash, pageHash, recordState, type NotebookData } from './merge';
import { SCHEMA_VERSION, assetIdsOf, type Asset, type Notebook, type Page } from './model';

export const CHUNK = 4 * 1024 * 1024;
/** 동시에 주고받는 조각 수. Apps Script는 요청마다 시작 시간이 들어 하나씩 보내면 느리다 */
export const PARALLEL = 3;
/** 서버가 조회 한 번에 받는 조각 수 */
const MAX_HAS = 64;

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
    // 조각은 여러 개가 회선을 나눠 쓰므로 느린 인터넷에서도 끝나도록 더 기다린다
    const timeout = action === 'put' || action === 'get' ? 300_000 : 120_000;
    for (let i = 1; ; i++) {
      let body: { ok?: boolean; error?: string };
      try {
        // text/plain: Apps Script가 처리하지 못하는 CORS 사전 요청을 피한다
        const res = await fetcher(endpoint, { method: 'POST', redirect: 'follow', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ ...payload, action, secret }), signal: AbortSignal.timeout(timeout), referrerPolicy: 'no-referrer' });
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
const bytesOf = async (b: Blob) => new Uint8Array(await b.arrayBuffer());

/** 작업을 최대 PARALLEL개씩 실행한다. 하나가 실패하면 새 작업은 시작하지 않고, 하던 것이 끝난 뒤 알린다 */
export async function pooled(jobs: (() => Promise<void>)[]): Promise<void> {
  let next = 0, failed = false, error: unknown;
  const worker = async () => {
    while (!failed && next < jobs.length) {
      try { await jobs[next++](); } catch (e) { if (!failed) { failed = true; error = e; } }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  if (failed) throw error;
}

async function downloadAll(call: Call, refs: BlobRef[], progress: Progress): Promise<Uint8Array[]> {
  const outs = refs.map((r) => new Uint8Array(r.size));
  const total = refs.reduce((n, r) => n + r.parts, 0);
  let done = 0;
  progress('받는 중', 0, total);
  await pooled(refs.flatMap((ref, n) => Array.from({ length: ref.parts }, (_, i) => async () => {
    const part = fromBase64((await call('get', { key: ref.key, part: i })).data);
    if (part.length !== Math.min(CHUNK, ref.size - i * CHUNK)) throw new SyncError('받은 파일의 크기가 맞지 않습니다.');
    outs[n].set(part, i * CHUNK);
    progress('받는 중', ++done, total);
  })));
  refs.forEach((ref, n) => { if (crc32(outs[n]) !== ref.crc) throw new SyncError('받은 파일의 무결성 검사에 실패했습니다. 다시 시도하세요.'); });
  return outs;
}

/** 같은 이름·크기의 조각이 이미 있으면 서버가 그대로 두므로 다시 보내도 안전하다 */
export async function uploadParts(call: Call, parts: { key: string; part: number; data: Blob }[], tick: (done: number, total: number) => void): Promise<void> {
  let done = 0;
  tick(0, parts.length);
  await pooled(parts.map(({ key, part, data }) => async () => {
    await call('put', { key, part, data: toBase64(await bytesOf(data)) });
    tick(++done, parts.length);
  }));
}
export const splitBlob = (key: string, blob: Blob) =>
  Array.from({ length: partsOf(blob.size) }, (_, part) => ({ key, part, data: blob.slice(part * CHUNK, (part + 1) * CHUNK) }));
/** Drive에 아직 없는 조각만 고른다. 여러 파일을 한 번에 묻는다 */
async function missingParts<T extends { key: string; part: number; data: Blob }>(call: Call, parts: T[]): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < parts.length; i += MAX_HAS) {
    const some = parts.slice(i, i + MAX_HAS);
    const missing: { key: string; part: number }[] = (await call('has', { parts: some.map((p) => ({ key: p.key, part: p.part, size: p.data.size })) })).missing;
    const names = new Set(missing.map((p) => `${p.key}/${p.part}`));
    out.push(...some.filter((p) => names.has(`${p.key}/${p.part}`)));
  }
  return out;
}

/** AI 열람용 PDF에 담기는 내용과 저장할 곳의 지문. 같으면 다시 만들지 않는다 */
export const pdfHash = (notebook: Notebook, pages: Page[], url: string) =>
  hashText(JSON.stringify([1, url, notebook.name, pages.map((p) => [p.id, pageHash(p)])]));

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
  const [state, ...files] = await downloadAll(call, [index.state, ...need], progress);
  need.forEach((ref, i) => assets.push({ id: ref.id, mime: ref.mime, name: ref.name, size: ref.size, blob: new Blob([files[i] as BlobPart], { type: ref.mime }) }));
  let raw: unknown;
  try { raw = JSON.parse(new TextDecoder().decode(state)); } catch { throw new SyncError('받은 노트 데이터가 손상되었습니다.'); }
  const data = validateNotebook(raw, index.id, new Set(assets.map((a) => a.id)));
  return { manifest: { app: 'tour-note' as const, schemaVersion: index.schemaVersion, createdAt: Date.parse(index.updatedAt), scope: 'selected' as const, notebooks: [], assets: [] }, notebooks: [data], assets };
}

/** 적용해도 되면 true. 바뀌는 내용이 없으면 호출되지 않는다. */
export type Confirm = (plan: MergePlan) => Promise<boolean>;
const hasChanges = (plan: MergePlan) => plan.added.length > 0 || plan.results.some((r) => r.notes.length > 0 || r.changes.some((c) => c.kind !== 'kept'));

/** 이 기기의 기록에 Drive의 이 버전까지 합쳤다고 남긴다 */
async function markSeen(id: string, rev: number, hash: string): Promise<void> {
  await atomicWrite([{ store: 'meta', put: { ...(await getSync(id)), seen: { rev, hash } }, key: syncKey(id) }]);
}

export type PullResult = 'none' | 'applied' | 'unchanged' | 'cancelled';
async function pull(call: Call, id: string, confirm: Confirm, progress: Progress): Promise<{ result: PullResult; index: RemoteIndex | null }> {
  const index: RemoteIndex | null = (await call('head', { id })).index;
  if (!index) return { result: 'none', index };
  const local = await localData(id);
  if (local && contentHash(local) === index.contentHash) return { result: 'unchanged', index };
  // 마지막으로 합친 뒤 Drive가 그대로면 이 기기의 변경만 있는 것이므로 받지 않는다
  const seen = local?.sync.seen;
  if (seen && seen.rev === index.rev && seen.hash === index.contentHash) return { result: 'unchanged', index };
  const plan = await planMerge(await fetchRemote(call, index, progress));
  const changed = hasChanges(plan);
  if (changed && !(await confirm(plan))) return { result: 'cancelled', index };
  await applyMerge(plan);
  await markSeen(id, index.rev, index.contentHash);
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
    const state = new TextEncoder().encode(JSON.stringify({ notebook, pages: data.pages, sync: { ...sync, seen: undefined } }));
    const stateCrc = crc32(state);
    const stateRef: BlobRef = { key: `s-${id}-${stateCrc.toString(36)}-${state.length}`, parts: partsOf(state.length), size: state.length, crc: stateCrc };
    const files: ReturnType<typeof splitBlob> = [];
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
      files.push(...splitBlob(ref.key, a.blob));
    }
    // 상태는 거의 항상 새 내용이므로 있는지 묻지 않고 바로 보낸다
    const parts = [...(await missingParts(call, files)), ...splitBlob(stateRef.key, new Blob([state as BlobPart]))];
    await uploadParts(call, parts, (done, total) => progress('보내는 중', done, total));
    const next = { name: notebook.name, pages: liveOrder(notebook, data.pages).length, schemaVersion: SCHEMA_VERSION, contentHash: hash, state: stateRef, assets };
    const committed = await call('commit', { id, baseRev: index?.rev ?? 0, index: next });
    if (committed.conflict) continue;
    await markSeen(id, committed.rev, hash);
    return 'sent';
  }
  throw new SyncError('다른 기기가 계속 보내는 중이라 완료하지 못했습니다. 잠시 후 다시 시도하세요.');
}
