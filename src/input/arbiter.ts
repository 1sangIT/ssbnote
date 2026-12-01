/**
 * 포인터 중재기: 어떤 접촉이 잉크/객체 조작(draw)이 되고, 어떤 것이 이동·확대(gesture)이며,
 * 어떤 것을 손바닥으로 보고 무시할지 결정한다. DOM에 의존하지 않아 단위 테스트가 가능하다.
 */
export interface PointerInput {
  id: number;
  type: 'pen' | 'touch' | 'mouse';
  x: number;
  y: number;
  t: number;
  /** CSS px 접촉 크기 (지원하지 않는 기기는 0 또는 1) */
  width?: number;
  height?: number;
}

export interface ArbiterConfig {
  penOnly: boolean;
  /** 펜을 뗀 뒤 새 터치를 무시하는 시간(ms) */
  penUpGuard: number;
  /** 펜 hover 감지 후 새 터치를 무시하는 시간(ms) */
  hoverGuard: number;
  /** 펜 전용 모드에서 손바닥으로 간주하는 접촉 크기(CSS px). 0이면 사용 안 함 */
  palmSize: number;
  /** 펜이 닿을 때, 이 시간 안에 시작한 터치 제스처는 손바닥으로 보고 화면을 되돌린다 */
  revertWindow: number;
}

export const DEFAULT_ARBITER: ArbiterConfig = { penOnly: false, penUpGuard: 500, hoverGuard: 300, palmSize: 60, revertWindow: 1000 };

export type RejectReason = 'pen-active' | 'pen-recent' | 'palm-size' | 'extra-pointer';
export type Action =
  | { kind: 'drawStart' | 'drawMove' | 'drawEnd' | 'drawCancel'; id: number }
  | { kind: 'gestureStart' }
  /** 직전 상태 대비 변화: 중심점 이동(dx,dy)과 확대 배율(scale, 중심 cx,cy) */
  | { kind: 'gestureMove'; dx: number; dy: number; scale: number; cx: number; cy: number }
  | { kind: 'gestureEnd'; swipe: 'next' | 'prev' | null; tap: boolean; x: number; y: number; twoTap?: boolean }
  | { kind: 'gestureRevert' }
  | { kind: 'rejected'; id: number; reason: RejectReason };

interface Tracked { input: PointerInput; startX: number; startY: number; startT: number; maxDist: number; role: 'draw' | 'gesture' | 'ignored' }

export class PointerArbiter {
  config: ArbiterConfig;
  private pointers = new Map<number, Tracked>();
  private penBlockedUntil = -Infinity;
  private gesture: { startT: number; multi: boolean; downs: number[]; maxDist: number; spoiled: boolean } | null = null;

  constructor(config: Partial<ArbiterConfig> = {}) { this.config = { ...DEFAULT_ARBITER, ...config }; }

  get penDown(): boolean { return [...this.pointers.values()].some((p) => p.input.type === 'pen'); }
  /** 펜이 닿아 있거나 방금까지 사용됨 → 화면 밖 UI의 손바닥 접촉도 억제 */
  penActive(t: number): boolean { return this.penDown || t < this.penBlockedUntil; }
  private byRole(role: Tracked['role']) { return [...this.pointers.values()].filter((p) => p.role === role); }
  private blockPen(until: number) { this.penBlockedUntil = Math.max(this.penBlockedUntil, until); }

  hover(input: PointerInput): void {
    if (input.type === 'pen') this.blockPen(input.t + this.config.hoverGuard);
  }

  /** wantsDraw: 현재 모드/위치에서 이 포인터가 그리기·조작을 시작할 수 있는지 */
  down(input: PointerInput, wantsDraw: boolean): Action[] {
    const out: Action[] = [];
    this.pointers.delete(input.id);
    const track = (role: Tracked['role']) =>
      this.pointers.set(input.id, { input, startX: input.x, startY: input.y, startT: input.t, maxDist: 0, role });
    const reject = (reason: RejectReason): Action[] => {
      track('ignored');
      return [...out, { kind: 'rejected', id: input.id, reason }];
    };

    if (input.type === 'pen') {
      // 놓친 pointerup으로 남은 펜 정리
      for (const [id, p] of this.pointers) if (p.input.type === 'pen') { if (p.role === 'draw') out.push({ kind: 'drawEnd', id }); this.pointers.delete(id); }
      // 먼저 닿은 손바닥이 만든 획/제스처를 취소
      for (const p of this.byRole('draw')) { out.push({ kind: 'drawCancel', id: p.input.id }); p.role = 'ignored'; }
      if (this.gesture) {
        out.push(input.t - this.gesture.startT <= this.config.revertWindow ? { kind: 'gestureRevert' } : { kind: 'gestureEnd', swipe: null, tap: false, x: input.x, y: input.y });
        this.gesture = null;
      }
      for (const p of this.pointers.values()) p.role = 'ignored';
      if (wantsDraw) { track('draw'); return [...out, { kind: 'drawStart', id: input.id }]; }
      track('gesture');
      return [...out, this.startGesture(input.t)];
    }

    if (input.type === 'touch') {
      if (this.penDown) return reject('pen-active');
      if (input.t < this.penBlockedUntil) return reject('pen-recent');
      if (this.config.penOnly && this.isPalm(input)) return reject('palm-size');
    }

    const drawing = this.byRole('draw')[0];
    if (drawing) {
      // 두 번째 손가락: 획이 막 시작됐으면 확대 제스처로 전환, 한참 쓰는 중이면 손바닥으로 간주
      if (input.type === 'touch' && drawing.input.type === 'touch' && input.t - drawing.startT < 300 && drawing.maxDist < 24) {
        out.push({ kind: 'drawCancel', id: drawing.input.id });
        drawing.role = 'gesture';
        track('gesture');
        const g = this.startGesture(input.t);
        this.gesture!.multi = true;
        this.gesture!.downs = [drawing.startT, input.t];
        return [...out, g];
      }
      return reject('extra-pointer');
    }
    if (this.gesture) {
      if (this.byRole('gesture').length >= 2) { this.gesture.spoiled = true; return reject('extra-pointer'); }
      track('gesture');
      this.gesture.multi = true;
      this.gesture.downs.push(input.t);
      return out;
    }
    if (wantsDraw) { track('draw'); return [{ kind: 'drawStart', id: input.id }]; }
    track('gesture');
    return [this.startGesture(input.t)];
  }

  private startGesture(t: number): Action { this.gesture = { startT: t, multi: false, downs: [t], maxDist: 0, spoiled: false }; return { kind: 'gestureStart' }; }
  private isPalm(p: PointerInput) { return this.config.palmSize > 0 && Math.max(p.width ?? 0, p.height ?? 0) >= this.config.palmSize; }

  move(input: PointerInput): Action[] {
    const p = this.pointers.get(input.id);
    if (!p) { this.hover(input); return []; }
    if (input.type === 'pen') this.blockPen(input.t + this.config.penUpGuard);
    // 접촉 면적이 점점 커지는 손바닥
    if (input.type === 'touch' && p.role !== 'ignored' && this.config.penOnly && this.isPalm(input)) {
      const out: Action[] = [{ kind: 'rejected', id: input.id, reason: 'palm-size' }];
      if (p.role === 'draw') out.unshift({ kind: 'drawCancel', id: input.id });
      else if (this.gesture) { out.unshift({ kind: 'gestureRevert' }); this.gesture = null; for (const q of this.byRole('gesture')) q.role = 'ignored'; }
      p.role = 'ignored';
      return out;
    }
    const snapshot = () => this.byRole('gesture').map((q) => ({ x: q.input.x, y: q.input.y }));
    const before = snapshot();
    p.input = input;
    p.maxDist = Math.max(p.maxDist, Math.hypot(input.x - p.startX, input.y - p.startY));
    if (p.role === 'draw') return [{ kind: 'drawMove', id: input.id }];
    if (p.role !== 'gesture' || !this.gesture) return [];
    this.gesture.maxDist = Math.max(this.gesture.maxDist, p.maxDist);
    const after = snapshot();
    const mid = (a: { x: number; y: number }[]) => ({ x: a.reduce((s, q) => s + q.x, 0) / a.length, y: a.reduce((s, q) => s + q.y, 0) / a.length });
    const a = mid(before), b = mid(after);
    let scale = 1;
    if (after.length === 2) {
      const d0 = Math.hypot(before[0].x - before[1].x, before[0].y - before[1].y);
      const d1 = Math.hypot(after[0].x - after[1].x, after[0].y - after[1].y);
      if (d0 > 8 && d1 > 8) scale = d1 / d0;
    }
    return [{ kind: 'gestureMove', dx: b.x - a.x, dy: b.y - a.y, scale, cx: b.x, cy: b.y }];
  }

  up(input: PointerInput): Action[] {
    const p = this.pointers.get(input.id);
    if (!p) return [];
    this.pointers.delete(input.id);
    if (input.type === 'pen') this.penBlockedUntil = input.t + this.config.penUpGuard;
    if (p.role === 'draw') return [{ kind: 'drawEnd', id: input.id }];
    if (p.role !== 'gesture' || !this.gesture) return [];
    this.gesture.maxDist = Math.max(this.gesture.maxDist, p.maxDist, Math.hypot(input.x - p.startX, input.y - p.startY));
    if (this.byRole('gesture').length) return [];
    const g = this.gesture;
    this.gesture = null;
    const dx = input.x - p.startX, dy = input.y - p.startY, dt = input.t - p.startT;
    const swipe = !g.multi && dt < 600 && Math.abs(dx) > 70 && Math.abs(dx) > Math.abs(dy) * 1.8 ? (dx < 0 ? 'next' : 'prev') : null;
    const tap = !g.multi && dt < 400 && Math.max(p.maxDist, Math.hypot(dx, dy)) < 10;
    // 두 손가락 탭: 거의 동시에 닿아, 움직이지 않고, 짧게. 손바닥 오인을 줄이기 위해 조건을 좁게 둔다.
    const twoTap = input.type === 'touch' && !g.spoiled && g.downs.length === 2 && g.downs[1] - g.downs[0] < 150 && input.t - g.downs[0] < 350 && g.maxDist < 10;
    return [{ kind: 'gestureEnd', swipe, tap, x: input.x, y: input.y, ...(twoTap ? { twoTap } : {}) }];
  }

  /** pointercancel: 터치 획은 버리고, 펜 획은 이미 쓴 내용을 보존(drawEnd)한다 */
  cancel(input: PointerInput): Action[] {
    const p = this.pointers.get(input.id);
    if (!p) return [];
    this.pointers.delete(input.id);
    if (input.type === 'pen') this.penBlockedUntil = input.t + this.config.penUpGuard;
    if (p.role === 'draw') return [{ kind: input.type === 'pen' ? 'drawEnd' : 'drawCancel', id: input.id }];
    if (p.role === 'gesture' && this.gesture && !this.byRole('gesture').length) {
      this.gesture = null;
      return [{ kind: 'gestureEnd', swipe: null, tap: false, x: input.x, y: input.y }];
    }
    return [];
  }

  reset(): void { this.pointers.clear(); this.gesture = null; this.penBlockedUntil = -Infinity; }
}
