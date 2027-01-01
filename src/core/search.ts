import type { Page } from './model';
import { stripInline } from '../render/text';

export interface SearchHit { pageId: string; index: number; field: '제목' | '목차' | '태그' | '본문' | '링크' | 'PDF'; snippet: string }

/** 공백 차이를 무시하고(PDF 텍스트의 띄어쓰기 오류 대비) 일치 위치의 발췌를 돌려준다. */
export function findIn(text: string, query: string): string | undefined {
  const orig = text.normalize('NFC');
  let compact = '';
  const map: number[] = [];
  for (let i = 0; i < orig.length; i++) {
    if (/\s/.test(orig[i])) continue;
    for (const c of orig[i].toLowerCase()) { compact += c; map.push(i); }
  }
  const q = query.normalize('NFC').toLowerCase().replace(/\s+/g, '');
  if (!q) return undefined;
  const at = compact.indexOf(q);
  if (at < 0) return undefined;
  const start = map[at];
  const end = map[at + q.length - 1] + 1;
  return (start > 20 ? '…' : '') + orig.slice(Math.max(0, start - 20), end + 40).replace(/\s+/g, ' ').trim();
}

export function searchPages(pages: Page[], query: string): SearchHit[] {
  const hits: SearchHit[] = [];
  pages.forEach((p, index) => {
    const fields: [SearchHit['field'], string][] = [
      ['제목', p.title], ['목차', p.section], ['태그', (p.tags ?? []).map((t) => `#${t}`).join(' ')],
      ...p.objects.flatMap((o): [SearchHit['field'], string][] => (o.type === 'text' || (o.type === 'box' && o.text) ? [['본문', stripInline(o.text!)]] : o.type === 'link' ? [['링크', `${o.label} ${o.url ?? ''}`]] : [])),
      ['PDF', p.pdfText],
    ];
    for (const [field, text] of fields) {
      const snippet = findIn(text, query);
      if (snippet) { hits.push({ pageId: p.id, index, field, snippet }); break; }
    }
  });
  return hits;
}
