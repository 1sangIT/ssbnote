import type { BoxObject, PageObject } from '../core/model';

export const BOX_MIN = 8;
export const BOX_WIDTH_RANGE: [number, number] = [0.5, 16];
/** 상자 테두리를 고를 때의 여유(화면 px) */
const EDGE = 12;

type Pt = { x: number; y: number };

/** 끌기 시작점과 끝점으로 상자를 만든다. 어느 방향으로 끌어도 되고 종이 밖으로는 나가지 않는다 */
export function boxFromDrag(a: Pt, b: Pt, width: number, height: number): { x: number; y: number; w: number; h: number } {
  const cx = (v: number) => Math.max(0, Math.min(width, v)), cy = (v: number) => Math.max(0, Math.min(height, v));
  const x = Math.min(cx(a.x), cx(b.x)), y = Math.min(cy(a.y), cy(b.y));
  return { x, y, w: Math.abs(cx(a.x) - cx(b.x)), h: Math.abs(cy(a.y) - cy(b.y)) };
}

/** 선의 가운데를 지나는 사각형(캔버스·PDF의 선은 경계 양쪽으로 그려지므로 반만큼 안으로 넣는다) */
export function boxFrame(o: BoxObject): { x: number; y: number; w: number; h: number; line: number } {
  const line = Math.min(o.lineWidth, o.w / 2, o.h / 2);
  return { x: o.x + line / 2, y: o.y + line / 2, w: o.w - line, h: o.h - line, line };
}

/** 누른 곳의 객체. 상자는 비어 있으므로 안쪽을 누르면 그 안의 글·이미지를 먼저 고른다.
 *  글 한 줄을 감싼 작은 상자에서도 글을 고를 수 있게 안쪽 여유는 상자 크기에 맞춰 줄인다 */
export function hitObject(objects: PageObject[], p: Pt, scale: number): PageObject | undefined {
  const top = [...objects].reverse();
  const pad = EDGE / scale;
  const inside = (o: PageObject, m = 0) => p.x >= o.x - m && p.x <= o.x + o.w + m && p.y >= o.y - m && p.y <= o.y + o.h + m;
  return top.find((o) => (o.type !== 'box' ? inside(o) : inside(o, pad) && !inside(o, -(o.lineWidth + Math.min(pad, Math.min(o.w, o.h) * 0.15))))) ?? top.find((o) => inside(o));
}
