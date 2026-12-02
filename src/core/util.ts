import type { Page } from './model';

export function parseRange(text: string, count: number): number[] {
  const out = new Set<number>();
  for (const part of text.split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = /^(\d+)(?:\s*[-~]\s*(\d+))?$/.exec(part);
    if (!m) throw new Error(`페이지 범위를 이해할 수 없습니다: "${part}" (예: 1-5, 9)`);
    const a = Number(m[1]), b = Number(m[2] ?? m[1]);
    if (a < 1 || b > count || a > b) throw new Error(`페이지 번호는 1~${count} 사이여야 합니다: "${part}"`);
    for (let i = a; i <= b; i++) out.add(i - 1);
  }
  if (!out.size) throw new Error('출력할 페이지를 입력하세요.');
  return [...out].sort((a, b) => a - b);
}

export function safeUrl(raw: string): string | undefined {
  const s = raw.trim();
  if (!s) return undefined;
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`);
    return ['http:', 'https:', 'mailto:'].includes(u.protocol) ? u.href : undefined;
  } catch { return undefined; }
}

/** 개요 목록에 올릴 제목 */
export const outlineTitle = (p: Pick<Page, 'title'>): string => p.title.trim();

/** 옛 버전이 PDF를 가져오며 자동으로 붙인 제목(본문 첫 줄, 또는 "파일명 번호")처럼 보이는지 */
export function looksAutoTitled(p: Pick<Page, 'title' | 'pdf' | 'pdfText'>): boolean {
  const t = p.title.trim();
  if (!p.pdf) return t === '표지'; // 옛 버전이 새 노트북 첫 쪽에 붙인 이름
  if (!t) return false;
  const text = p.pdfText.trim();
  return t === text.split('\n')[0]?.slice(0, 40) || (!text && t.endsWith(` ${p.pdf.pageIndex + 1}`));
}
