import type { BoxObject, PageObject, TextObject } from '../core/model';
import { LINE_HEIGHT, TEXT_PAD, layoutStyledLines, measurer } from './text';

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

/** 채우기 색. tint는 글이 잘 보이도록 테두리 색을 흰색에 12%만 섞는다(밑의 내용은 가린다) */
export function boxFill(o: BoxObject): string | undefined {
  if (!o.fill) return undefined;
  if (o.fill === 'white') return '#ffffff';
  const n = parseInt(o.color.slice(1), 16);
  return `#${[16, 8, 0].map((s) => Math.round(255 - (255 - ((n >> s) & 255)) * 0.12).toString(16).padStart(2, '0')).join('')}`;
}

type Measure = (size: number) => (s: string, bold: boolean) => number;
const screenMeasure: Measure = (size) => (s, bold) => measurer(size, bold)(s);

/** 상자 안의 글을 글 상자처럼 다루기 위한 모양. 위아래 가운데에 놓는다(줄은 그릴 때 가운데로 맞춘다) */
export function boxText(o: BoxObject, measure: Measure = screenMeasure): TextObject {
  const { line } = boxFrame(o);
  const fontSize = o.fontSize ?? 14;
  const t: TextObject = { id: o.id, type: 'text', x: o.x + line, y: 0, w: o.w - line * 2, h: 0, text: o.text ?? '', fontSize, color: o.textColor ?? '#111111', bold: o.bold, underline: o.underline };
  t.h = layoutStyledLines(t, measure(fontSize)).height;
  t.y = o.y + (o.h - t.h) / 2;
  return t;
}

/** 처음 쓸 때의 글자 크기: 상자 높이에 맞추되 너무 크거나 작지 않게 */
export const boxFontSize = (o: BoxObject, pageWidth: number): number =>
  Math.round(Math.max(pageWidth / 50, Math.min(pageWidth / 25, o.h * 0.4)));

/** 글이 상자에 들어가는 글자 크기. 먼저 줄이 꺾이지 않는 크기(절반까지)를 찾고, 없으면 높이만 맞춘다. 키우지는 않는다 */
export function fitBoxFont(o: BoxObject, measure: Measure = screenMeasure): number {
  const start = o.fontSize ?? 14;
  const rows = (o.text ?? '').split('\n').length;
  const { line } = boxFrame(o);
  const room = o.h - line * 2 + TEXT_PAD * 2; // 글 위아래 여백은 상자 선에 겹쳐도 된다
  const fits = (size: number, oneLine: boolean) => {
    const t = boxText({ ...o, fontSize: size }, measure);
    return t.h <= room && (!oneLine || Math.round((t.h - TEXT_PAD * 2) / (size * LINE_HEIGHT)) === rows);
  };
  for (let s = start; s >= Math.max(4, start / 2); s -= 0.5) if (fits(s, true)) return s;
  for (let s = start; s > 4; s -= 0.5) if (fits(s, false)) return s;
  return Math.min(start, 4);
}

/** 누른 곳의 객체. 채우거나 글을 쓴 상자는 통째로 고르고, 빈 상자는 안쪽을 누르면 그 안의 글·이미지를 먼저 고른다.
 *  글 한 줄을 감싼 작은 상자에서도 글을 고를 수 있게 안쪽 여유는 상자 크기에 맞춰 줄인다 */
export function hitObject(objects: PageObject[], p: Pt, scale: number): PageObject | undefined {
  const top = [...objects].reverse();
  const pad = EDGE / scale;
  const inside = (o: PageObject, m = 0) => p.x >= o.x - m && p.x <= o.x + o.w + m && p.y >= o.y - m && p.y <= o.y + o.h + m;
  return top.find((o) => (o.type !== 'box' || o.fill || o.text ? inside(o) : inside(o, pad) && !inside(o, -(o.lineWidth + Math.min(pad, Math.min(o.w, o.h) * 0.15))))) ?? top.find((o) => inside(o));
}
