import { describe, expect, it } from 'vitest';
import { PointerArbiter, type Action, type PointerInput } from '../src/input/arbiter';

const p = (id: number, type: PointerInput['type'], t: number, x = 100, y = 100, size = 10): PointerInput => ({ id, type, t, x, y, width: size, height: size });
const kinds = (a: Action[]) => a.map((x) => x.kind + ('reason' in x ? `:${x.reason}` : ''));

describe('팜 리젝션', () => {
  it('펜이 닿아 있는 동안의 터치는 잉크도 이동·확대도 만들지 않는다', () => {
    const a = new PointerArbiter({ penOnly: true });
    expect(kinds(a.down(p(1, 'pen', 0), true))).toEqual(['drawStart']);
    expect(kinds(a.down(p(2, 'touch', 50, 300, 400), false))).toEqual(['rejected:pen-active']);
    expect(a.move(p(2, 'touch', 60, 340, 460))).toEqual([]);
    expect(a.up(p(2, 'touch', 70))).toEqual([]);
    expect(kinds(a.move(p(1, 'pen', 80, 120, 130)))).toEqual(['drawMove']);
    expect(kinds(a.up(p(1, 'pen', 90)))).toEqual(['drawEnd']);
  });
  it('일반 모드(손가락 필기 허용)에서도 펜 사용 중 터치는 무시한다', () => {
    const a = new PointerArbiter({ penOnly: false });
    a.down(p(1, 'pen', 0), true);
    expect(kinds(a.down(p(2, 'touch', 5), true))).toEqual(['rejected:pen-active']);
  });
  it('펜을 뗀 직후의 터치는 무시하고, 시간이 지나면 허용한다', () => {
    const a = new PointerArbiter({ penOnly: true, penUpGuard: 500 });
    a.down(p(1, 'pen', 0), true);
    a.up(p(1, 'pen', 100));
    expect(kinds(a.down(p(2, 'touch', 400), false))).toEqual(['rejected:pen-recent']);
    a.up(p(2, 'touch', 450));
    expect(kinds(a.down(p(3, 'touch', 700), false))).toEqual(['gestureStart']);
  });
  it('펜 hover 직후의 터치(먼저 닿는 손바닥)를 무시한다', () => {
    const a = new PointerArbiter({ penOnly: true, hoverGuard: 300 });
    a.hover(p(1, 'pen', 1000));
    expect(kinds(a.down(p(2, 'touch', 1100), false))).toEqual(['rejected:pen-recent']);
  });
  it('손바닥이 먼저 닿아 화면을 움직였다면 펜이 닿을 때 되돌린다', () => {
    const a = new PointerArbiter({ penOnly: true });
    a.down(p(2, 'touch', 0, 300, 500), false);
    a.move(p(2, 'touch', 50, 300, 530));
    expect(kinds(a.down(p(1, 'pen', 120), true))).toEqual(['gestureRevert', 'drawStart']);
    expect(a.move(p(2, 'touch', 130, 300, 600))).toEqual([]);
    expect(a.up(p(2, 'touch', 140))).toEqual([]);
  });
  it('일반 모드에서 손바닥이 먼저 만든 획은 펜이 닿으면 취소한다', () => {
    const a = new PointerArbiter();
    expect(kinds(a.down(p(2, 'touch', 0), true))).toEqual(['drawStart']);
    expect(kinds(a.down(p(1, 'pen', 40), true))).toEqual(['drawCancel', 'drawStart']);
    expect(a.up(p(2, 'touch', 60))).toEqual([]);
  });
  it('펜 전용 모드에서 큰 접촉면은 손바닥으로 본다', () => {
    const a = new PointerArbiter({ penOnly: true, palmSize: 60 });
    expect(kinds(a.down(p(1, 'touch', 0, 100, 100, 80), false))).toEqual(['rejected:palm-size']);
  });
  it('접촉면이 커지는 중에 손바닥으로 판정되면 화면 이동을 되돌린다', () => {
    const a = new PointerArbiter({ penOnly: true, palmSize: 60 });
    a.down(p(1, 'touch', 0, 100, 100, 20), false);
    a.move(p(1, 'touch', 20, 100, 140, 30));
    expect(kinds(a.move(p(1, 'touch', 40, 100, 150, 70)))).toEqual(['gestureRevert', 'rejected:palm-size']);
  });
  it('펜 전용 모드의 손가락(wantsDraw=false)은 그리지 않는다', () => {
    const a = new PointerArbiter({ penOnly: true });
    expect(kinds(a.down(p(1, 'touch', 0), false))).toEqual(['gestureStart']);
    expect(kinds(a.move(p(1, 'touch', 10, 120, 100)))).toEqual(['gestureMove']);
  });
});

describe('제스처', () => {
  it('두 손가락 확대: 배율과 중심점을 계산한다', () => {
    const a = new PointerArbiter({ penOnly: true });
    a.down(p(1, 'touch', 0, 100, 100), false);
    a.down(p(2, 'touch', 10, 200, 100), false);
    const [m] = a.move(p(2, 'touch', 20, 300, 100)) as Extract<Action, { kind: 'gestureMove' }>[];
    expect(m.scale).toBeCloseTo(2);
    expect(m.cx).toBe(200);
    expect(m.dx).toBe(50);
  });
  it('손가락 필기 중 곧바로 두 번째 손가락이 닿으면 획을 취소하고 확대로 전환한다', () => {
    const a = new PointerArbiter();
    a.down(p(1, 'touch', 0), true);
    expect(kinds(a.down(p(2, 'touch', 80, 200, 100), true))).toEqual(['drawCancel', 'gestureStart']);
  });
  it('한참 쓰는 중에 닿은 두 번째 터치는 무시한다', () => {
    const a = new PointerArbiter();
    a.down(p(1, 'touch', 0), true);
    a.move(p(1, 'touch', 400, 200, 200));
    expect(kinds(a.down(p(2, 'touch', 500), true))).toEqual(['rejected:extra-pointer']);
  });
  it('가로 쓸기는 다음/이전, 짧은 접촉은 탭', () => {
    const a = new PointerArbiter();
    a.down(p(1, 'touch', 0, 300, 100), false);
    a.move(p(1, 'touch', 100, 150, 110));
    expect(a.up(p(1, 'touch', 150, 150, 110))[0]).toMatchObject({ swipe: 'next', tap: false });
    a.down(p(2, 'touch', 1000), false);
    expect(a.up(p(2, 'touch', 1080))[0]).toMatchObject({ swipe: null, tap: true });
  });
  it('두 손가락 제스처 뒤에는 쓸기로 판정하지 않는다', () => {
    const a = new PointerArbiter();
    a.down(p(1, 'touch', 0, 300, 100), false);
    a.down(p(2, 'touch', 5, 320, 100), false);
    a.move(p(1, 'touch', 50, 100, 100));
    a.up(p(2, 'touch', 60, 320, 100));
    expect(a.up(p(1, 'touch', 90, 100, 100))[0]).toMatchObject({ swipe: null });
  });
});

describe('pointercancel', () => {
  it('터치 획은 버리고 펜 획은 보존한다', () => {
    const a = new PointerArbiter();
    a.down(p(1, 'touch', 0), true);
    expect(kinds(a.cancel(p(1, 'touch', 10)))).toEqual(['drawCancel']);
    a.down(p(2, 'pen', 1000), true);
    expect(kinds(a.cancel(p(2, 'pen', 1010)))).toEqual(['drawEnd']);
    expect(a.penDown).toBe(false);
  });
  it('pointerup을 놓친 펜이 있어도 다음 펜 입력이 동작한다', () => {
    const a = new PointerArbiter();
    a.down(p(1, 'pen', 0), true);
    expect(kinds(a.down(p(2, 'pen', 500), true))).toEqual(['drawEnd', 'drawStart']);
  });
});

describe('두 손가락 탭', () => {
  const tap = (second: number, end: number, move = 0, extra = false) => {
    const a = new PointerArbiter({ penOnly: true });
    a.down(p(1, 'touch', 0, 100, 100), false);
    a.down(p(2, 'touch', second, 200, 100), false);
    if (extra) a.down(p(3, 'touch', second + 5, 300, 100), false);
    if (move) a.move(p(2, 'touch', second + 20, 200 + move, 100));
    a.up(p(1, 'touch', end - 10, 100, 100));
    return a.up(p(2, 'touch', end, 200 + move, 100))[0];
  };
  it('거의 동시에 짧게 두드리면 인식한다', () => expect(tap(40, 180)).toMatchObject({ twoTap: true }));
  it('늦게 닿거나, 오래 누르거나, 움직이거나, 세 번째 접촉이 있으면 아니다', () => {
    for (const r of [tap(200, 300), tap(20, 600), tap(20, 150, 40), tap(20, 150, 0, true)]) expect(r).not.toHaveProperty('twoTap');
  });
  it('손가락 필기 모드에서도 획을 남기지 않고 인식한다', () => {
    const a = new PointerArbiter();
    a.down(p(1, 'touch', 0, 100, 100), true);
    expect(kinds(a.down(p(2, 'touch', 30, 200, 100), true))).toContain('drawCancel');
    a.up(p(2, 'touch', 120, 200, 100));
    expect(a.up(p(1, 'touch', 130, 100, 100))[0]).toMatchObject({ twoTap: true });
  });
  it('펜을 쓰는 중의 두 접촉은 실행 취소가 되지 않는다', () => {
    const a = new PointerArbiter({ penOnly: true });
    a.down(p(9, 'pen', 0), true);
    a.down(p(1, 'touch', 10), false); a.down(p(2, 'touch', 20), false);
    expect([...a.up(p(1, 'touch', 80)), ...a.up(p(2, 'touch', 90))]).toEqual([]);
  });
});
