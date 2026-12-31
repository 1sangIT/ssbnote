import type { Paper, PaperColor, PaperTemplate } from '../core/model';

export const PAPER_COLORS: Record<PaperColor, string> = { white: '#ffffff', ivory: '#fbf7ea', yellow: '#fff3a8' };
export const TEMPLATE_NAMES: Record<PaperTemplate, string> = {
  blank: '무지', lined: '줄노트', grid: '모눈노트', dot: '도트노트', legal: '리갈패드',
  cornell: '코넬노트', checklist: '체크리스트', mandalart: '만다라트', quadrant: '4분면', weekly: '주간 계획', monthly: '월간 달력', visit: '방문 기록',
};
/** 선택 목록에서 묶어 보여 주는 순서 */
export const TEMPLATE_GROUPS: [string, PaperTemplate[]][] = [
  ['기본', ['blank', 'lined', 'grid', 'dot', 'legal']],
  ['양식', ['cornell', 'checklist', 'mandalart', 'quadrant', 'weekly', 'monthly', 'visit']],
];
export const COLOR_NAMES: Record<PaperColor, string> = { white: '흰색', ivory: '아이보리', yellow: '노란색' };

export interface Line { x1: number; y1: number; x2: number; y2: number; color: string; width: number }
export interface Rect { x: number; y: number; w: number; h: number; color: string }
/** rects(칸 배경)를 먼저, 그 위에 선과 점을 그린다 */
export interface PaperSpec { fill: string; rects: Rect[]; lines: Line[]; dots: { x: number; y: number }[]; dotColor: string; dotRadius: number }

/** 화면과 PDF 출력이 공유하는 종이 정의. */
export function paperSpec(paper: Paper, w: number, h: number): PaperSpec {
  const spec: PaperSpec = { fill: PAPER_COLORS[paper.color], rects: [], lines: [], dots: [], dotColor: '#a8adb5', dotRadius: 0.8 };
  const line = (x1: number, y1: number, x2: number, y2: number, color = '#c9ced6', width = 0.6) => spec.lines.push({ x1, y1, x2, y2, color, width });
  const t = paper.template;
  if (t === 'lined' || t === 'legal') {
    const color = t === 'legal' ? '#a9bfd0' : '#c9ced6';
    for (let y = RULE_FIRST; y < h - 12; y += RULE_GAP) line(0, y, w, y, color);
    if (t === 'legal') { line(62, 0, 62, h, '#d97b73', 0.9); line(66, 0, 66, h, '#d97b73', 0.9); }
  } else if (t === 'grid') {
    const g = 18;
    for (let x = (w % g) / 2; x <= w; x += g) line(x, 0, x, h, '#d6dae0', 0.5);
    for (let y = (h % g) / 2; y <= h; y += g) line(0, y, w, y, '#d6dae0', 0.5);
  } else if (t === 'dot') {
    const g = 18;
    for (let y = g; y < h - 4; y += g) for (let x = g; x < w - 4; x += g) spec.dots.push({ x, y });
  } else drawForm(t, w, h, spec, line);
  return spec;
}

const STRONG = '#7d8590', SOFT = '#b9bfc8', RULE = '#c9ced6';
const TINT = '#eceef2', TINT_STRONG = '#d9dde4';
const MARGIN = 24;
const TITLE_H = 44;

/** 칸이 있는 양식. 모든 위치를 용지 크기에서 계산하므로 A5·가로에서도 같은 구성이 된다. */
function drawForm(t: PaperTemplate, w: number, h: number, spec: PaperSpec, line: (x1: number, y1: number, x2: number, y2: number, color?: string, width?: number) => void): void {
  const L = MARGIN, T = MARGIN, R = w - MARGIN, B = h - MARGIN;
  const rect = (x: number, y: number, rw: number, rh: number, color = TINT) => spec.rects.push({ x, y, w: rw, h: rh, color });
  const frame = (x: number, y: number, x2: number, y2: number, color = STRONG, width = 1) => {
    line(x, y, x2, y, color, width); line(x2, y, x2, y2, color, width); line(x2, y2, x, y2, color, width); line(x, y2, x, y, color, width);
  };
  const rules = (x1: number, x2: number, from: number, to: number) => { for (let y = from + RULE_GAP; y < to - 6; y += RULE_GAP) line(x1, y, x2, y, RULE, 0.6); };
  /** 제목 자리를 뺀 나머지를 cols×rows로 나누고 칸마다 머리띠를 둔다 */
  const board = (cols: number, rows: number, head: number) => {
    const top = T + TITLE_H, cw = (R - L) / cols, ch = (B - top) / rows;
    for (let r = 0; r < rows; r++) rect(L, top + r * ch, R - L, head);
    for (let r = 0; r < rows; r++) line(L, top + r * ch + head, R, top + r * ch + head, SOFT, 0.6);
    for (let r = 1; r < rows; r++) line(L, top + r * ch, R, top + r * ch, STRONG, 1);
    for (let c = 1; c < cols; c++) line(L + c * cw, top, L + c * cw, B, STRONG, 1);
    frame(L, top, R, B);
  };
  if (t === 'cornell') {
    const top = T + TITLE_H, cue = w * 0.3, sum = h * 0.8;
    rules(cue + 10, R, top, sum);
    line(L, top, R, top, STRONG, 1.2);
    line(cue, top, cue, sum, STRONG, 1.2);
    line(L, sum, R, sum, STRONG, 1.2);
  } else if (t === 'checklist') {
    const top = T + TITLE_H, gap = 30, box = 13;
    line(L, top, R, top, STRONG, 1.2);
    for (let y = top + gap; y <= B; y += gap) {
      frame(L + 2, y - 7 - box, L + 2 + box, y - 7, STRONG, 0.9);
      line(L + box + 12, y, R, y, RULE, 0.6);
    }
  } else if (t === 'mandalart') {
    const cw = (R - L) / 9, ch = (B - T) / 9;
    const cell = (c: number, r: number, color?: string) => rect(L + c * cw, T + r * ch, cw, ch, color);
    // 가운데 묶음의 세부 목표 8칸과, 그것을 옮겨 적는 바깥 묶음들의 가운데 칸
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
      if (r === 1 && c === 1) continue;
      cell(3 + c, 3 + r);
      cell(3 * c + 1, 3 * r + 1);
    }
    cell(4, 4, TINT_STRONG);
    for (let i = 1; i < 9; i++) if (i % 3) { line(L + i * cw, T, L + i * cw, B, SOFT, 0.6); line(L, T + i * ch, R, T + i * ch, SOFT, 0.6); }
    for (const i of [3, 6]) { line(L + i * cw, T, L + i * cw, B, STRONG, 1.6); line(L, T + i * ch, R, T + i * ch, STRONG, 1.6); }
    frame(L, T, R, B, STRONG, 1.6);
  } else if (t === 'quadrant') board(2, 2, 26);
  else if (t === 'weekly') { if (w > h) board(4, 2, 24); else board(2, 4, 24); }
  else if (t === 'monthly') {
    const top = T + TITLE_H, head = 22, cw = (R - L) / 7, ch = (B - top - head) / 6;
    rect(L, top, R - L, head);
    for (let c = 1; c < 7; c++) line(L + c * cw, top, L + c * cw, B, SOFT, 0.7);
    for (let r = 0; r < 6; r++) line(L, top + head + r * ch, R, top + head + r * ch, r ? SOFT : STRONG, r ? 0.7 : 1);
    frame(L, top, R, B);
  } else if (t === 'visit') {
    // 제목 / 사진 칸 + 기본 정보 줄 / 메모 줄 / 후속 할 일 3칸
    const top = T + TITLE_H, photoR = L + (R - L) * 0.45, photoB = top + 12 + (h - top) * 0.27;
    const rows = 3, gap = 28, todo = B - rows * gap - 8;
    line(L, top, R, top, STRONG, 1.2);
    frame(L, top + 12, photoR, photoB, SOFT, 1);
    rules(photoR + 14, R, top + 8, photoB + 7);
    rules(L, R, photoB + 6, todo - 4);
    rect(L, todo, R - L, B - todo);
    for (let i = 1; i <= rows; i++) {
      const y = todo + i * gap;
      frame(L + 8, y - 19, L + 21, y - 6, STRONG, 0.9);
      line(L + 30, y - 2, R - 8, y - 2, SOFT, 0.6);
    }
  }
}

export const RULE_FIRST = 64;
export const RULE_GAP = 24;
/** 줄 종이에서 타이핑할 글 상자의 위치: 글줄이 괘선 위에 놓이도록 맞춘다. 줄 종이가 아니면 undefined */
export function ruledTextBox(paper: Paper, width: number, height: number, x: number, y: number, lineHeight: number, pad: number) {
  if (paper.template !== 'lined' && paper.template !== 'legal') return undefined;
  const fontSize = RULE_GAP / lineHeight;
  const last = RULE_FIRST + Math.floor((height - 12 - RULE_FIRST) / RULE_GAP) * RULE_GAP;
  const line = Math.min(last, Math.max(RULE_FIRST, RULE_FIRST + Math.ceil((y - RULE_FIRST) / RULE_GAP) * RULE_GAP));
  const margin = paper.template === 'legal' ? 70 : 24;
  const left = x < margin + 60 ? margin : Math.min(x, width - 120);
  // 기준선이 괘선보다 4pt 위에 오게 한다 (text.ts의 기준선 계산과 같은 식)
  const baseline = pad + fontSize * ((lineHeight - 1.448) / 2 + 1.16);
  return { x: left, y: line - 4 - baseline, w: width - left - 16, fontSize };
}

export function drawPaper(ctx: CanvasRenderingContext2D, paper: Paper, w: number, h: number): void {
  const spec = paperSpec(paper, w, h);
  ctx.fillStyle = spec.fill;
  ctx.fillRect(0, 0, w, h);
  for (const r of spec.rects) { ctx.fillStyle = r.color; ctx.fillRect(r.x, r.y, r.w, r.h); }
  for (const l of spec.lines) {
    ctx.strokeStyle = l.color; ctx.lineWidth = l.width;
    ctx.beginPath(); ctx.moveTo(l.x1, l.y1); ctx.lineTo(l.x2, l.y2); ctx.stroke();
  }
  if (spec.dots.length) {
    ctx.fillStyle = spec.dotColor;
    ctx.beginPath();
    for (const d of spec.dots) { ctx.moveTo(d.x + spec.dotRadius, d.y); ctx.arc(d.x, d.y, spec.dotRadius, 0, Math.PI * 2); }
    ctx.fill();
  }
}
