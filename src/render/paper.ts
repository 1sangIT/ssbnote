import type { Paper, PaperColor, PaperTemplate } from '../core/model';

export const PAPER_COLORS: Record<PaperColor, string> = { white: '#ffffff', ivory: '#fbf7ea', yellow: '#fff3a8' };
export const TEMPLATE_NAMES: Record<PaperTemplate, string> = { blank: '무지', lined: '줄노트', grid: '모눈노트', dot: '도트노트', legal: '리갈패드' };
export const COLOR_NAMES: Record<PaperColor, string> = { white: '흰색', ivory: '아이보리', yellow: '노란색' };

export interface Line { x1: number; y1: number; x2: number; y2: number; color: string; width: number }
export interface PaperSpec { fill: string; lines: Line[]; dots: { x: number; y: number }[]; dotColor: string; dotRadius: number }

/** 화면과 PDF 출력이 공유하는 종이 정의. 리갈패드는 항상 노란색이다. */
export function paperSpec(paper: Paper, w: number, h: number): PaperSpec {
  const spec: PaperSpec = { fill: PAPER_COLORS[paper.template === 'legal' ? 'yellow' : paper.color], lines: [], dots: [], dotColor: '#a8adb5', dotRadius: 0.8 };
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
  }
  return spec;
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
