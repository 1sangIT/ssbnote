import type { TextObject } from '../core/model';

export const FONT_FAMILY = 'TourNoteSans';
export const LINE_HEIGHT = 1.35;
export const TEXT_PAD = 3;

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

export interface StyledSpan { text: string; bold: boolean }

/** **굵게** 인라인 마크업을 파싱한다(닫히지 않은 **는 일반 문자로 유지). */
export function parseInlineBold(text: string, defaultBold = false): StyledSpan[] {
  const out: StyledSpan[] = [];
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf('**', i);
    if (start < 0) {
      if (i < text.length) out.push({ text: text.slice(i), bold: defaultBold });
      break;
    }
    const end = text.indexOf('**', start + 2);
    if (end < 0) {
      out.push({ text: text.slice(i), bold: defaultBold });
      break;
    }
    if (start > i) out.push({ text: text.slice(i, start), bold: defaultBold });
    if (end > start + 2) out.push({ text: text.slice(start + 2, end), bold: true });
    i = end + 2;
  }
  return out;
}

export function stripInlineBold(text: string): string {
  return parseInlineBold(text).map((s) => s.text).join('');
}

/** 줄바꿈 + 인라인 **굵게** 스팬을 함께 계산한다. 화면·캔버스·PDF가 동일하게 사용한다. */
export function layoutStyledLines(
  o: TextObject,
  measure: (s: string, bold: boolean) => number = (s, b) => measurer(o.fontSize, b)(s),
): { lines: StyledSpan[][]; height: number } {
  const maxWidth = Math.max(o.fontSize, o.w - TEXT_PAD * 2);
  const out: StyledSpan[][] = [];
  const lineWidth = (spans: StyledSpan[]) => spans.reduce((w, sp) => w + measure(sp.text, sp.bold), 0);
  const pushSpan = (line: StyledSpan[], text: string, bold: boolean) => {
    if (!text) return;
    const last = line[line.length - 1];
    if (last && last.bold === bold) last.text += text;
    else line.push({ text, bold });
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
    const spans = parseInlineBold(para, !!o.bold);
    let line: StyledSpan[] = [];
    let curW = 0;
    for (const sp of spans) {
      for (const tok of sp.text.match(TOKEN) ?? []) {
        const tw = measure(tok, sp.bold);
        if (curW + tw <= maxWidth) { pushSpan(line, tok, sp.bold); curW += tw; continue; }
        if (/^\s+$/.test(tok)) { out.push(line); line = []; curW = 0; continue; }
        if (line.length) { trimLineEnd(line); out.push(line); line = []; curW = 0; }
        if (tw <= maxWidth) { pushSpan(line, tok, sp.bold); curW = tw; continue; }
        for (const ch of tok) {
          const cw = measure(ch, sp.bold);
          if (line.length && curW + cw > maxWidth) { out.push(line); line = []; curW = 0; }
          pushSpan(line, ch, sp.bold);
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
  const lines = wrapText(stripInlineBold(o.text), Math.max(o.fontSize, o.w - TEXT_PAD * 2), measure);
  return { lines, height: lines.length * o.fontSize * LINE_HEIGHT + TEXT_PAD * 2 };
}
