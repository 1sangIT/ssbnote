import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { createNotebook, db, getAsset, getDeletedPages, getNotebook, getPages, getSync, purgePage, putAsset, putPage } from '../src/core/db';
import { newNotebook, uid, type Page } from '../src/core/model';
import { CHUNK, PARALLEL, checkUrl, httpCall, pdfHash, pooled, receive, send, type Call } from '../src/core/sync';
// @ts-expect-error 테스트 전용 JS 모듈
import { createFakeDrive } from './fake-drive.mjs';

const SECRET = 'test-secret-0123456789';
const URL_ = 'https://script.google.com/macros/s/ABC_def-1/exec';
const STORES = ['notebooks', 'pages', 'assets', 'meta'] as const;
type Dump = [string, IDBValidKey, unknown][];
const devices: Record<string, Dump> = {};
let current = 'A';
async function use(name: string) {
  const d = await db();
  const dump: Dump = [];
  for (const s of STORES) {
    for (const k of await d.getAllKeys(s)) dump.push([s, k, await d.get(s, k as string)]);
    await d.clear(s);
  }
  devices[current] = dump;
  for (const [s, k, v] of devices[name] ?? []) await d.put(s as 'meta', v, s === 'meta' ? (k as string) : undefined);
  current = name;
}

let drive: ReturnType<typeof createFakeDrive>;
let log: string[];
let call: Call;
const fetcher = (async (_url: string, init: RequestInit) => {
  log.push(JSON.parse(init.body as string).action);
  return new Response(drive.post(init.body));
}) as unknown as typeof fetch;
beforeEach(async () => {
  const d = await db();
  for (const s of STORES) await d.clear(s);
  for (const k of Object.keys(devices)) delete devices[k];
  current = 'A';
  drive = createFakeDrive(SECRET);
  log = [];
  call = httpCall(URL_, SECRET, fetcher);
});

const yes = async () => true;
async function seed(assetSize = CHUNK * 2 + 123) {
  const n = await createNotebook(newNotebook('동기화'));
  const [p] = await getPages(n);
  const bytes = new Uint8Array(assetSize).map((_, i) => (i * 31) % 251);
  const asset = { id: uid(), mime: 'image/png', name: 'big.png', size: bytes.length, blob: new Blob([bytes]) };
  await putAsset(asset);
  p.objects = [{ id: uid(), type: 'image', assetId: asset.id, x: 0, y: 0, w: 10, h: 10 }];
  await putPage(p);
  return { id: n.id, asset, bytes };
}
const first = async (id: string) => (await getPages((await getNotebook(id))!))[0];
async function draw(id: string, y: number) {
  const p: Page = await first(id);
  p.strokes.push({ id: uid(), tool: 'pen', color: '#111111', size: 2, pressure: false, points: [0, y, 0.5, 5, y, 0.5] });
  await putPage(p);
}

describe('Drive 동기화', () => {
  it('큰 자산을 나눠 보내고 새 기기에서 그대로 받는다', async () => {
    const { id, asset, bytes } = await seed();
    expect(await send(call, id, yes)).toBe('sent');
    expect(drive.names().filter((n: string) => n.startsWith(`blob-a-${asset.id}`))).toHaveLength(3);
    await use('B');
    expect(await receive(call, id, yes)).toBe('applied');
    expect(new Uint8Array(await (await getAsset(asset.id))!.blob.arrayBuffer())).toEqual(bytes);
    expect((await first(id)).objects).toHaveLength(1);
  });
  it('두 번째부터는 자산을 다시 올리거나 받지 않고, 변화가 없으면 아무것도 올리지 않는다', async () => {
    const { id } = await seed();
    await send(call, id, yes);
    await use('B'); await receive(call, id, yes);
    log = [];
    expect(await send(call, id, yes)).toBe('unchanged');
    expect(log).toEqual(['head']);
    await draw(id, 1);
    log = [];
    expect(await send(call, id, yes)).toBe('sent');
    expect(log.filter((a) => a === 'put')).toHaveLength(1);
    await use('A');
    log = [];
    expect(await receive(call, id, yes)).toBe('applied');
    expect(log.filter((a) => a === 'get')).toHaveLength(1);
    expect((await first(id)).strokes).toHaveLength(1);
  });
  it('양쪽에서 수정한 뒤 보내면 먼저 합치고, 상대도 같은 결과를 받는다', async () => {
    const { id } = await seed(100);
    await send(call, id, yes);
    await use('B'); await receive(call, id, yes); await draw(id, 1); await draw(id, 2); await send(call, id, yes);
    await use('A'); await draw(id, 3);
    expect(await send(call, id, yes)).toBe('sent');
    const titles = async () => (await getPages((await getNotebook(id))!)).map((p) => `${p.title}:${p.strokes.length}`);
    expect(await titles()).toEqual([':1', '제목 없음 (충돌 사본):2']);
    await use('B'); await receive(call, id, yes);
    expect(await titles()).toEqual([':1', '제목 없음 (충돌 사본):2']);
    expect(await send(call, id, yes)).toBe('unchanged');
  });
  it('미리 보기에서 취소하면 이 기기와 Drive가 모두 그대로다', async () => {
    const { id } = await seed(100);
    await send(call, id, yes);
    await use('B'); await receive(call, id, yes); await draw(id, 1); await send(call, id, yes);
    await use('A'); await draw(id, 2);
    const before = drive.names().sort();
    expect(await send(call, id, async () => false)).toBe('cancelled');
    expect(drive.names().sort()).toEqual(before);
    expect((await first(id)).strokes).toHaveLength(1);
  });
  it('그 사이 다른 기기가 보냈으면 덮어쓰지 않고 다시 합친다', async () => {
    const { id } = await seed(100);
    await send(call, id, yes);
    await use('B'); await receive(call, id, yes); await draw(id, 1);
    await use('A'); await draw(id, 2);
    let raced = false;
    const racing: Call = async (action, payload) => {
      if (action === 'commit' && !raced) {
        raced = true;
        await use('B'); await send(call, id, yes); await use('A');
      }
      return call(action, payload);
    };
    expect(await send(racing, id, yes)).toBe('sent');
    expect(await getPages((await getNotebook(id))!)).toHaveLength(2);
    await use('B'); await receive(call, id, yes);
    expect(await getPages((await getNotebook(id))!)).toHaveLength(2);
  });
  it('올리는 중에 끊기면 Drive의 이전 상태가 유지되고, 다시 보내면 이어서 완료한다', async () => {
    const { id } = await seed(100);
    await send(call, id, yes);
    await draw(id, 1);
    const broken: Call = (action, payload) => (action === 'commit' ? Promise.reject(new Error('끊김')) : call(action, payload));
    await expect(send(broken, id, yes)).rejects.toThrow('끊김');
    expect((await call('head', { id })).index.rev).toBe(1);
    expect(await send(call, id, yes)).toBe('sent');
    expect((await call('head', { id })).index.rev).toBe(2);
  });
  it('이전 상태 파일은 일정 개수만 남긴다', async () => {
    const { id } = await seed(100);
    for (let i = 0; i < 9; i++) { await draw(id, i); await send(call, id, yes); }
    expect(drive.names().filter((n: string) => n.startsWith('blob-s-'))).toHaveLength(6);
    expect((await call('list')).notebooks).toEqual([expect.objectContaining({ id, rev: 9, pages: 1 })]);
  });
  it('Drive의 데이터가 손상되면 거부하고 이 기기를 바꾸지 않는다', async () => {
    const { id } = await seed(100);
    await send(call, id, yes);
    const state = drive.files.find((f: { getName(): string }) => f.getName().startsWith('blob-s-'));
    state.setContent('x'.repeat(state.getSize()));
    await use('B');
    await expect(receive(call, id, yes)).rejects.toThrow('무결성');
    expect(await getNotebook(id)).toBeUndefined();
  });
  it('글씨만 바뀌면 확인·올리기·확정 세 번만 요청한다', async () => {
    const { id } = await seed();
    await send(call, id, yes);
    await draw(id, 1);
    log = [];
    expect(await send(call, id, yes)).toBe('sent');
    expect(log).toEqual(['head', 'put', 'commit']);
  });
  it('다른 기기가 보냈으면 건너뛰지 않고 받아 합친다', async () => {
    const { id } = await seed(100);
    await send(call, id, yes);
    await use('B'); await receive(call, id, yes); await draw(id, 1); await send(call, id, yes);
    await use('A');
    log = [];
    expect(await send(call, id, yes)).toBe('unchanged');
    expect(log).toEqual(['head', 'get']);
    expect((await first(id)).strokes).toHaveLength(1);
    await draw(id, 2);
    log = [];
    expect(await send(call, id, yes)).toBe('sent');
    expect(log).toEqual(['head', 'put', 'commit']);
    await use('B');
    expect(await receive(call, id, yes)).toBe('applied');
    expect(await getPages((await getNotebook(id))!)).toHaveLength(1); // 충돌 사본 없음
    expect((await first(id)).strokes).toHaveLength(2);
  });
  it('합치기를 취소했거나 페이지를 영구 삭제했으면 다음에 다시 받아 확인한다', async () => {
    const { id } = await seed(100);
    await send(call, id, yes);
    await use('B'); await receive(call, id, yes); await draw(id, 1); await send(call, id, yes);
    await use('A'); await draw(id, 2);
    expect(await send(call, id, async () => false)).toBe('cancelled');
    log = [];
    await send(call, id, yes);
    expect(log).toContain('get');
    expect((await getSync(id)).seen).toBeDefined();
    const page = (await getPages((await getNotebook(id))!))[1];
    await putPage({ ...page, deletedAt: Date.now() });
    await purgePage((await getDeletedPages(id))[0]);
    log = [];
    await send(call, id, yes);
    expect(log).toContain('get');
  });
  it('사진이 여러 장이어도 한 번만 묻고, 중간에 끊긴 뒤에는 없는 조각만 올린다', async () => {
    const { id, asset } = await seed();
    const p = await first(id);
    for (let i = 0; i < 4; i++) {
      const a = { ...asset, id: uid(), size: 50 + i, blob: new Blob([new Uint8Array(50 + i)]) };
      await putAsset(a);
      p.objects.push({ id: uid(), type: 'image', assetId: a.id, x: 0, y: 0, w: 10, h: 10 });
    }
    await putPage(p);
    let puts = 0;
    const flaky: Call = (action, payload) => (action === 'put' && ++puts > 4 ? Promise.reject(new Error('끊김')) : call(action, payload));
    await expect(send(flaky, id, yes)).rejects.toThrow('끊김');
    expect((await call('head', { id })).index).toBeNull();
    log = [];
    expect(await send(call, id, yes)).toBe('sent');
    expect(log.filter((a) => a === 'has')).toHaveLength(1);
    expect(log.filter((a) => a === 'put')).toHaveLength(4); // 자산 7조각 중 남은 3 + 상태 1
    await use('B');
    expect(await receive(call, id, yes)).toBe('applied');
    expect((await first(id)).objects).toHaveLength(5);
  });
  it('동시에 정해진 수까지만 실행하고, 실패하면 하던 것이 끝난 뒤 알린다', async () => {
    let running = 0, most = 0, started = 0, ended = 0;
    const job = (fail = false) => async () => {
      started++; most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, fail ? 1 : 10));
      running--; ended++;
      if (fail) throw new Error('실패');
    };
    await pooled(Array.from({ length: 10 }, () => job()));
    expect([most, started]).toEqual([PARALLEL, 10]);
    started = ended = 0;
    await expect(pooled([job(true), ...Array.from({ length: 9 }, () => job())])).rejects.toThrow('실패');
    expect(started).toBe(PARALLEL);
    expect(ended).toBe(started);
  });
  it('AI용 PDF 지문은 내용·이름·연결이 바뀔 때만 달라진다', async () => {
    const { id } = await seed(100);
    const hash = async (url = 'u') => { const n = (await getNotebook(id))!; return pdfHash(n, await getPages(n), url); };
    const before = await hash();
    expect(await hash()).toBe(before);
    expect(await hash('other')).not.toBe(before);
    await draw(id, 1);
    expect(await hash()).not.toBe(before);
  });
  it('비밀번호·주소·식별자를 검증한다', async () => {
    await expect(httpCall(URL_, 'wrong', fetcher)('ping')).rejects.toThrow('비밀번호');
    expect(() => checkUrl('http://script.google.com/macros/s/a/exec')).toThrow();
    expect(() => checkUrl('https://evil.example/macros/s/a/exec')).toThrow();
    await expect(call('get', { key: '../x', part: 0 })).rejects.toThrow('식별자');
    const unset = createFakeDrive('short');
    expect(JSON.parse(unset.post(JSON.stringify({ secret: 'short', action: 'ping' }))).ok).toBe(false);
    const html = (async () => new Response('<html>로그인</html>')) as unknown as typeof fetch;
    await expect(httpCall(URL_, SECRET, html)('ping')).rejects.toThrow('모든 사용자');
  });
});
