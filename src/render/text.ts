import type { TextObject } from '../core/model';

export const FONT_FAMILY = 'TourNoteSans';
export const LINE_HEIGHT = 1.35;
export const TEXT_PAD = 3;
/** 밑줄의 위치(기준선에서 윗변까지)와 두께. 글자 크기에 대한 비율이며 화면과 PDF가 함께 쓴다 */
export const UNDERLINE_OFFSET = 0.11;
export const UNDERLINE_WIDTH = 0.06;

const CJK = '\\u1100-\\u11ff\\u3000-\\u9fff\\uac00-\\ud7af\\uf900-\\ufaff\\uff00-\\uffef';
const TOKEN = new RegExp(`[${CJK}]|\\s+|[^\\s${CJK}]+`, 'g');

/** 화면과 PDF가 공유하는 줄바꿈. CJK는 글자 단위, 라틴 문자는 단어 단위 */
export function wrapText(text: string, maxWidth: number, measure: (s: string) => number): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const tok of para.match(TOKEN) ?? []) {
      if (measure(line + tok) <= maxWidth) { line += tok; continue; }
      if (/^\s+$/.test(tok)) { out.push(line); line = ''; continue; }
      if (line) { out.push(line.trimEnd()); line = ''; }
      if (measure(tok) <= maxWidth) { line = tok; continue; }
      for (const ch of tok) {
        if (line && measure(line + ch) > maxWidth) { out.push(line); line = ''; }
        line += ch;
      }
    }
    out.push(line);
  }
  return out;
}

export interface StyledSpan { text: string; bold: boolean; underline: boolean }
export type InlineMark = '**' | '__';

/** 밑줄 표시. 빈칸으로 쓴 "____"나 "이름__ 부서__"는 밑줄로 보지 않는다 */
const UNDERLINE = /(_*)__([^\s_]|[^\s_].*?[^\s_])__(?!_)/g;
const BOLD = /\*\*(.+?)\*\*/g;

/** 한 줄의 **굵게**와 __밑줄__을 읽는다(겹쳐 써도 된다). 닫히지 않은 표시는 일반 문자로 둔다. */
export function parseInline(line: string, bold = false, underline = false): StyledSpan[] {
  // 1) 굵게 표시를 걷어내며 글자마다 굵기를 기록하고, 2) 남은 글에서 밑줄 표시를 찾는다
  let text = '';
  const bolds: boolean[] = [];
  const add = (s: string, b: boolean) => { text += s; for (let k = 0; k < s.length; k++) bolds.push(b); };
  let i = 0;
  while (i < line.length) {
    const start = line.indexOf('**', i), end = start < 0 ? -1 : line.indexOf('**', start + 2);
    if (end < 0) { add(line.slice(i), bold); break; }
    add(line.slice(i, start), bold);
    add(line.slice(start + 2, end), true);
    i = end + 2;
  }
  const out: StyledSpan[] = [];
  const emit = (from: number, to: number, u: boolean) => {
    for (let k = from; k < to; k++) {
      const last = out[out.length - 1];
      if (last && last.bold === bolds[k] && last.underline === u) last.text += text[k];
      else out.push({ text: text[k], bold: bolds[k], underline: u });
    }
  };
  let at = 0;
  for (const m of text.matchAll(UNDERLINE)) {
    if (m[1]) continue; // 밑줄 문자가 셋 이상 이어지면 빈칸 표시
    emit(at, m.index, underline);
    emit(m.index + 2, m.index + 2 + m[2].length, true);
    at = m.index + m[0].length;
  }
  emit(at, text.length, underline);
  return out;
}

/** 표시를 뺀 글자만 */
export function stripInline(text: string): string {
  return text.split('\n').map((l) => parseInline(l).map((s) => s.text).join('')).join('\n');
}

/** 선택한 부분에 표시를 붙이거나 뗀다. 여러 줄이면 줄마다 붙이고, 모두 붙어 있을 때만 뗀다. 선택할 글자가 없으면 undefined */
export function toggleInline(value: string, start: number, end: number, mark: InlineMark): { value: string; start: number; end: number } | undefined {
  const MARKS: InlineMark[] = ['**', '__'];
  const parts: { from: number; to: number; core: string; layers: InlineMark[] }[] = [];
  let ls = 0;
  for (const line of value.split('\n')) {
    const le = ls + line.length;
    let a = Math.max(ls, start), b = Math.min(le, end);
    while (a < b && /\s/.test(value[a])) a++;
    while (b > a && /\s/.test(value[b - 1])) b--;
    if (a < b) {
      const layers: InlineMark[] = []; // 안쪽부터
      for (let m; (m = MARKS.find((x) => b - a > 4 && value.startsWith(x, a) && value.startsWith(x, b - 2)));) { layers.unshift(m); a += 2; b -= 2; }
      let from = a - layers.length * 2, to = b + layers.length * 2;
      for (let m; (m = MARKS.find((x) => from - 2 >= ls && to + 2 <= le && value.startsWith(x, from - 2) && value.startsWith(x, to)));) { layers.push(m); from -= 2; to += 2; }
      parts.push({ from, to, core: value.slice(a, b), layers });
    }
    ls = le + 1;
  }
  if (!parts.length) return undefined;
  const remove = parts.every((p) => p.layers.includes(mark));
  let out = '', at = 0, ns = 0, ne = 0;
  parts.forEach((p, n) => {
    let { core, layers } = p;
    if (remove) layers = layers.filter((m) => m !== mark);
    else if (!layers.includes(mark)) {
      core = core.replace(mark === '**' ? BOLD : /__([^\s_]|[^\s_].*?[^\s_])__/g, '$1');
      layers = [mark, ...layers];
    }
    // 한 줄이면 글자만, 여러 줄이면 표시까지 선택해 두어야 다시 눌러 뗄 수 있다
    out += value.slice(at, p.from);
    if (!n) ns = out.length;
    out += [...layers].reverse().join('');
    if (parts.length === 1) ns = out.length;
    out += core;
    ne = out.length;
    out += layers.join('');
    if (parts.length > 1) ne = out.length;
    at = p.to;
  });
  return { value: out + value.slice(at), start: ns, end: ne };
}

/** 줄바꿈 + 인라인 **굵게**·__밑줄__ 스팬을 함께 계산한다. 화면·캔버스·PDF가 동일하게 사용한다. */
export function layoutStyledLines(
  o: TextObject,
  measure: (s: string, bold: boolean) => number = (s, b) => measurer(o.fontSize, b)(s),
): { lines: StyledSpan[][]; height: number } {
  const maxWidth = Math.max(o.fontSize, o.w - TEXT_PAD * 2);
  const out: StyledSpan[][] = [];
  const lineWidth = (spans: StyledSpan[]) => spans.reduce((w, sp) => w + measure(sp.text, sp.bold), 0);
  const pushSpan = (line: StyledSpan[], text: string, { bold, underline }: StyledSpan) => {
    if (!text) return;
    const last = line[line.length - 1];
    if (last && last.bold === bold && last.underline === underline) last.text += text;
    else line.push({ text, bold, underline });
  };
  const trimLineEnd = (line: StyledSpan[]) => {
    while (line.length) {
      const last = line[line.length - 1];
      last.text = last.text.trimEnd();
      if (last.text) break;
      line.pop();
    }
  };
  for (const para of o.text.split('\n')) {
    const spans = parseInline(para, !!o.bold, !!o.underline);
    let line: StyledSpan[] = [];
    let curW = 0;
    for (const sp of spans) {
      for (const tok of sp.text.match(TOKEN) ?? []) {
        const tw = measure(tok, sp.bold);
        if (curW + tw <= maxWidth) { pushSpan(line, tok, sp); curW += tw; continue; }
        if (/^\s+$/.test(tok)) { out.push(line); line = []; curW = 0; continue; }
        if (line.length) { trimLineEnd(line); out.push(line); line = []; curW = 0; }
        if (tw <= maxWidth) { pushSpan(line, tok, sp); curW = tw; continue; }
        for (const ch of tok) {
          const cw = measure(ch, sp.bold);
          if (line.length && curW + cw > maxWidth) { out.push(line); line = []; curW = 0; }
          pushSpan(line, ch, sp);
          curW = lineWidth(line);
        }
      }
    }
    out.push(line);
  }
  return { lines: out, height: out.length * o.fontSize * LINE_HEIGHT + TEXT_PAD * 2 };
}

let measureCtx: CanvasRenderingContext2D | null = null;
export function measurer(fontSize: number, bold = false): (s: string) => number {
  measureCtx ??= document.createElement('canvas').getContext('2d')!;
  return (s) => { measureCtx!.font = `${bold ? '700 ' : ''}100px ${FONT_FAMILY}, sans-serif`; return (measureCtx!.measureText(s).width * fontSize) / 100; };
}
export function layoutText(o: TextObject, measure = measurer(o.fontSize, !!o.bold)): { lines: string[]; height: number } {
  const lines = wrapText(stripInline(o.text), Math.max(o.fontSize, o.w - TEXT_PAD * 2), measure);
  return { lines, height: lines.length * o.fontSize * LINE_HEIGHT + TEXT_PAD * 2 };
}
