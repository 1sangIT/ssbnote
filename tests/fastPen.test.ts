import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FastPen, intersect, subtract, type PenArea } from '../src/input/fastPen';

const box = (l: number, t: number, r: number, b: number) => ({ l, t, r, b });
const size = (bs: { l: number; t: number; r: number; b: number }[]) => bs.reduce((n, b) => n + (b.r - b.l) * (b.b - b.t), 0);

describe('빠른 펜 영역', () => {
  it('위에 뜬 막대를 뺀 나머지만 남긴다', () => {
    const rest = subtract(box(0, 0, 100, 100), box(40, 40, 60, 60));
    expect(size(rest)).toBe(9600);
    for (const b of rest) expect(intersect(b, box(40, 40, 60, 60))).toBeNull();
    expect(subtract(box(0, 0, 10, 10), box(20, 20, 30, 30))).toEqual([box(0, 0, 10, 10)]);
    expect(subtract(box(0, 0, 10, 10), box(-5, -5, 30, 30))).toEqual([]);
  });
});

describe('도우미 앱 연결', () => {
  let calls: { path: string; body: any }[], fail: boolean, area: PenArea | null, down: object | undefined, pen: FastPen;
  const paths = () => calls.map((c) => c.path);
  beforeEach(() => {
    vi.useFakeTimers();
    calls = []; fail = false; down = undefined;
    area = { boxes: [box(10, 20, 110, 220)], color: '#111111', width: 2 };
    vi.stubGlobal('window', { devicePixelRatio: 2, innerHeight: 800, screen: { height: 830 } });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (fail) throw new TypeError('no helper');
      const path = new URL(url).pathname;
      calls.push({ path, body: init.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify(path === '/v1/status' ? { lastDown: down } : { ok: true }));
    }));
    pen = new FastPen(() => area);
  });
  afterEach(() => { pen.stop(); vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('기기 픽셀로 바꿔 알리고, 바뀌지 않으면 가끔만 다시 알린다', async () => {
    pen.start();
    await vi.advanceTimersByTimeAsync(1200);
    expect(calls).toEqual([{ path: '/v1/state', body: { regions: [[20, 100, 220, 500]], color: '#111111', width: 4, ttl: 4000 } }]);
    await vi.advanceTimersByTimeAsync(1500);
    expect(calls.length).toBe(2);
  });
  it('펜이 닿은 좌표로 화면 위치를 맞춘다', async () => {
    pen.start();
    await vi.advanceTimersByTimeAsync(300);
    down = { x: 100, y: 248, agoMs: 5 };
    pen.penDown(50, 100);
    await vi.advanceTimersByTimeAsync(10);
    pen.penUp(900);
    await vi.advanceTimersByTimeAsync(300);
    expect(calls.at(-1)!.body.regions).toEqual([[20, 88, 220, 488]]);
  });
  it('이어서 쓰는 동안은 지우지 않고 펜이 쉬면 한 번 지운다', async () => {
    pen.start();
    await vi.advanceTimersByTimeAsync(300);
    pen.penDown(50, 100); pen.penUp(900);
    await vi.advanceTimersByTimeAsync(500);
    pen.penDown(60, 100);
    await vi.advanceTimersByTimeAsync(1500);
    pen.penUp(900);
    expect(paths()).not.toContain('/v1/clear');
    await vi.advanceTimersByTimeAsync(1000);
    expect(paths().filter((p) => p === '/v1/clear').length).toBe(1);
  });
  it('펜을 쓰지 않는 도구로 바꾸면 바로 끈다', async () => {
    pen.start();
    await vi.advanceTimersByTimeAsync(300);
    area = null; pen.poke();
    expect(paths().at(-1)).toBe('/v1/off');
    await vi.advanceTimersByTimeAsync(5000);
    expect(paths().filter((p) => p === '/v1/off').length).toBe(1);
  });
  it('도우미가 없으면 오류 없이 쉬었다가 다시 찾는다', async () => {
    fail = true; pen.start();
    await vi.advanceTimersByTimeAsync(9000);
    expect(fetch).toHaveBeenCalledTimes(1);
    pen.penDown(1, 1); pen.penUp(0);
    fail = false;
    await vi.advanceTimersByTimeAsync(2000);
    expect(paths()[0]).toBe('/v1/state');
  });
});
