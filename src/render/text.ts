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

let measureCtx: CanvasRenderingContext2D | null = null;
export function measurer(fontSize: number, bold = false): (s: string) => number {
  measureCtx ??= document.createElement('canvas').getContext('2d')!;
  return (s) => { measureCtx!.font = `${bold ? '700 ' : ''}100px ${FONT_FAMILY}, sans-serif`; return (measureCtx!.measureText(s).width * fontSize) / 100; };
}
export function layoutText(o: TextObject, measure = measurer(o.fontSize, !!o.bold)): { lines: string[]; height: number } {
  const lines = wrapText(o.text, Math.max(o.fontSize, o.w - TEXT_PAD * 2), measure);
  return { lines, height: lines.length * o.fontSize * LINE_HEIGHT + TEXT_PAD * 2 };
}
