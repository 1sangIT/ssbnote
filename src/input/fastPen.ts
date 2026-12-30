/**
 * 비우즈(Viwoods) 빠른 펜: 기기에 설치한 도우미 앱에 "어디에, 어떤 펜으로" 쓰는지 알려 주면
 * 비우즈 펜 엔진이 선을 화면에 먼저 보여 준다. 실제 획은 지금처럼 이 앱이 그리고 저장하며,
 * 펜이 쉬면 미리 보여 준 선을 지운다. 도우미 앱이 없거나 멈추면 원래 방식 그대로 동작한다.
 */
export const HELPER_URL = 'http://127.0.0.1:47821';

export interface Box { l: number; t: number; r: number; b: number }
/** 미리보기를 그려도 되는 영역(화면 CSS px)과 펜 모양 */
export interface PenArea { boxes: Box[]; color: string; width: number }

const TTL = 4000, BEAT = 1500, POLL = 300, RETRY = 10_000;

/** area에서 hole과 겹치는 부분을 뺀 나머지 */
export function subtract(area: Box, hole: Box): Box[] {
  const l = Math.max(area.l, hole.l), t = Math.max(area.t, hole.t), r = Math.min(area.r, hole.r), b = Math.min(area.b, hole.b);
  if (l >= r || t >= b) return [area];
  return [
    { l: area.l, t: area.t, r: area.r, b: t }, { l: area.l, t: b, r: area.r, b: area.b },
    { l: area.l, t, r: l, b }, { l: r, t, r: area.r, b },
  ].filter((x) => x.r > x.l && x.b > x.t);
}
export function intersect(a: Box, b: Box): Box | null {
  const x = { l: Math.max(a.l, b.l), t: Math.max(a.t, b.t), r: Math.min(a.r, b.r), b: Math.min(a.b, b.b) };
  return x.r > x.l && x.b > x.t ? x : null;
}

async function call(path: string, body?: unknown, wait = 3000): Promise<Record<string, unknown>> {
  const r = await fetch(HELPER_URL + path, {
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }), cache: 'no-store', signal: AbortSignal.timeout(wait),
  });
  if (!r.ok) throw new Error(`helper ${r.status}`);
  return r.json();
}

/** 도우미 앱이 응답하고 펜 엔진을 쓸 수 있는지 */
export async function helperReady(): Promise<boolean> {
  // 브라우저가 처음에 접근 허용을 물을 수 있으므로 넉넉히 기다린다
  try { const s = await call('/v1/hello', undefined, 60_000); return s.app === 'ssbnote-viwoods' && s.ready === true; }
  catch { return false; }
}

export class FastPen {
  private timer: ReturnType<typeof setInterval> | undefined;
  private clearTimer: ReturnType<typeof setTimeout> | undefined;
  /** 웹 화면 왼쪽 위의 기기 화면 위치(기기 px). 펜이 닿은 두 좌표를 비교해 알아낸다 */
  private offset: { x: number; y: number } | null = null;
  private sent = '';
  private sentAt = -Infinity;
  private retryAt = -Infinity;
  private shown = false;
  private writing = false;

  /** want: 지금 미리보기를 켤 영역. 쓰지 않을 때는 null */
  constructor(private want: () => PenArea | null) {}

  start(): void { this.timer ??= setInterval(() => this.poll(), POLL); }
  stop(): void {
    clearInterval(this.timer); this.timer = undefined;
    clearTimeout(this.clearTimer);
    this.send(null);
  }
  /** 도구·화면이 바뀌었을 때 기다리지 않고 바로 알린다 */
  poke(): void { if (this.timer) this.poll(); }
  /** 화면 크기가 바뀌면 위치를 다시 맞춘다 */
  moved(): void { this.offset = null; this.poke(); }

  penDown(x: number, y: number): void {
    if (!this.on) return;
    clearTimeout(this.clearTimer);
    this.shown = this.writing = true;
    if (!this.offset) void this.locate(x, y, performance.now());
  }
  /** 펜이 쉬고 delay가 지나면 미리 보여 준 선을 지운다. 이어서 쓰면 미뤄진다 */
  penUp(delay: number): void {
    this.writing = false;
    if (!this.shown) return;
    clearTimeout(this.clearTimer);
    this.clearTimer = setTimeout(() => this.clear(), delay);
  }
  /** 실행 취소·확대·쪽 이동처럼 화면이 바뀔 때 미리보기를 바로 지운다 */
  clear(): void {
    clearTimeout(this.clearTimer);
    if (!this.shown) return;
    this.shown = this.writing;
    call('/v1/clear', { all: true }).catch(() => {});
  }

  private get on(): boolean { return this.sent !== ''; }
  private poll(): void {
    if (this.writing) { if (this.on && performance.now() - this.sentAt >= BEAT) this.post(this.sent); return; }
    this.send(this.want());
  }
  private send(area: PenArea | null): void {
    const now = performance.now();
    if (!area?.boxes.length) {
      if (!this.on) return;
      this.sent = '';
      this.shown = false;
      call('/v1/off', {}).catch(() => {});
      return;
    }
    if (now < this.retryAt) return;
    const k = window.devicePixelRatio || 1;
    const o = this.offset ?? { x: 0, y: Math.max(0, window.screen.height - window.innerHeight) * k };
    const body = JSON.stringify({
      regions: area.boxes.map((b) => [b.l * k + o.x, b.t * k + o.y, b.r * k + o.x, b.b * k + o.y].map(Math.round)),
      color: area.color, width: Math.round(area.width * k * 10) / 10, ttl: TTL,
    });
    if (body !== this.sent || now - this.sentAt >= BEAT) this.post(body);
  }
  private post(body: string): void {
    this.sent = body;
    this.sentAt = performance.now();
    call('/v1/state', JSON.parse(body)).catch(() => {
      // 도우미가 없거나 멈췄다: 한동안 조용히 있다가 다시 찾는다
      if (this.sent === body) this.sent = '';
      this.retryAt = performance.now() + RETRY;
    });
  }
  private async locate(x: number, y: number, at: number): Promise<void> {
    try {
      const d = (await call('/v1/status')).lastDown as { x: number; y: number; agoMs: number } | undefined;
      // 도우미가 본 펜 접촉이 방금 이 접촉인지 시각으로 확인한다
      if (!d || Math.abs(performance.now() - at - d.agoMs) > 250) return;
      const k = window.devicePixelRatio || 1;
      this.offset = { x: d.x - x * k, y: d.y - y * k };
    } catch { /* 다음 획에서 다시 */ }
  }
}
