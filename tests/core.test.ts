import { describe, expect, it, vi } from 'vitest';
import { History } from '../src/core/history';
import { clonePage, contentOf, newPage, normalizePage, paperDimensions, resizeContent, uid, type Stroke } from '../src/core/model';
import { Saver } from '../src/core/saver';
import { searchPages } from '../src/core/search';
import { parseRange, safeUrl } from '../src/core/util';
import { erase, isNearlyStraight, lassoSelect, linePoints, penPath } from '../src/render/ink';
import { TEMPLATE_GROUPS, TEMPLATE_NAMES, paperSpec, ruledTextBox } from '../src/render/paper';
import { wrapText } from '../src/render/text';
import { clampView, fitView, recenter, toPage, toScreen, zoomAt } from '../src/render/view';

const stroke = (points: number[], extra: Partial<Stroke> = {}): Stroke => ({ id: uid(), tool: 'pen', color: '#111111', size: 2, pressure: false, points, ...extra });
const line = stroke([0, 50, 0.5, 100, 50, 0.5]);

describe('좌표 변환', () => {
  it('확대·이동 후에도 페이지 좌표가 왕복 보존된다', () => {
    let v = fitView(600, 840, 400, 700);
    v = zoomAt(v, 3, 120, 300, 0.1, 16);
    const s = toScreen(v, 321, 654);
    const q = toPage(v, s.x, s.y);
    expect(q.x).toBeCloseTo(321); expect(q.y).toBeCloseTo(654);
  });
  it('확대 중심 아래의 지점은 고정된다', () => {
    const v = fitView(600, 840, 400, 700);
    const before = toPage(v, 100, 200);
    const after = toPage(zoomAt(v, 2.5, 100, 200, 0.01, 100), 100, 200);
    expect(after.x).toBeCloseTo(before.x); expect(after.y).toBeCloseTo(before.y);
  });
  it('화면 회전 시 보던 중심 지점을 유지한다', () => {
    const v = zoomAt(fitView(600, 840, 400, 700), 3, 200, 350, 0.1, 16);
    const c = toPage(v, 200, 350);
    const r = recenter(v, 400, 700, 700, 400, 1);
    expect(toPage(r, 350, 200).x).toBeCloseTo(c.x);
    expect(toPage(r, 350, 200).y).toBeCloseTo(c.y);
  });
  it('페이지가 화면보다 작으면 가운데, 크면 범위 안으로 제한', () => {
    expect(clampView({ scale: 0.5, tx: -999, ty: 0 }, 600, 840, 500, 600).tx).toBe(100);
    expect(clampView({ scale: 2, tx: 999, ty: 0 }, 600, 840, 500, 600).tx).toBe(40);
  });
});

describe('필기', () => {
  it('획 지우개: 점 사이 긴 선분의 가운데를 스쳐도 지운다', () => {
    expect(erase([line], { x: 50, y: 40 }, { x: 50, y: 60 }, 2, 'stroke', uid)).toEqual([]);
  });
  it('부분 지우개: 닿은 부분만 잘라 두 획으로 나눈다', () => {
    const out = erase([line], { x: 50, y: 50 }, { x: 50, y: 50 }, 5, 'partial', uid);
    expect(out).toHaveLength(2);
    expect(Math.max(...out[0].points.filter((_, i) => i % 3 === 0))).toBeLessThan(45);
    expect(Math.min(...out[1].points.filter((_, i) => i % 3 === 0))).toBeGreaterThan(55);
  });
  it('닿지 않으면 같은 배열을 돌려준다(불필요한 기록 방지)', () => {
    const list = [line];
    expect(erase(list, { x: 0, y: 0 }, { x: 10, y: 0 }, 3, 'stroke', uid)).toBe(list);
  });
  it('올가미는 절반 이상 포함된 획만 선택한다', () => {
    const inside = stroke([10, 10, 0.5, 20, 20, 0.5]);
    const outside = stroke([200, 200, 0.5, 210, 210, 0.5]);
    expect(lassoSelect([inside, outside], [{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 50, y: 50 }, { x: 0, y: 50 }])).toEqual([inside]);
  });
  it('점 하나(탭)도 그려지고 경로에 NaN이 없다', () => {
    const d = penPath(stroke([5, 5, 0.5]));
    expect(d.startsWith('M')).toBe(true);
    expect(d).not.toContain('NaN');
  });
});

describe('페이지 데이터', () => {
  it('크기 변경 시 모든 내용이 새 용지 안에 남는다', () => {
    const page = newPage('n');
    page.strokes = [stroke([0, 0, 0.5, page.width, page.height, 0.5])];
    page.objects = [{ id: 'o', type: 'text', x: 400, y: 700, w: 190, h: 100, text: 'a', fontSize: 16, color: '#000000' }];
    const r = resizeContent(contentOf(page), 595.28, 419.53);
    const o = r.objects[0];
    expect(o.x + o.w).toBeLessThanOrEqual(r.width + 0.01);
    expect(o.y + o.h).toBeLessThanOrEqual(r.height + 0.01);
    r.strokes[0].points.forEach((v, i) => { if (i % 3 < 2) { expect(v).toBeGreaterThanOrEqual(-0.01); expect(v).toBeLessThanOrEqual((i % 3 ? r.height : r.width) + 0.01); } });
  });
  it('복제는 모든 객체를 포함하되 독립적이다', () => {
    const page = newPage('a');
    page.strokes = [line];
    page.objects = [{ id: 'i', type: 'image', assetId: 'x', x: 0, y: 0, w: 1, h: 1 }];
    page.pdf = { assetId: 'pdf', pageIndex: 3 };
    const c = clonePage(page, 'b');
    expect(c.notebookId).toBe('b');
    expect(c.id).not.toBe(page.id);
    expect(c.strokes[0].id).not.toBe(line.id);
    expect(c.pdf).toEqual(page.pdf);
    c.strokes[0].points[0] = 99;
    expect(line.points[0]).toBe(0);
  });
  it('누락 필드가 있는 이전 데이터를 보존하며 보정한다', () => {
    const p = normalizePage({ id: 'p', notebookId: 'n', title: '옛 페이지' });
    expect(p).toMatchObject({ id: 'p', title: '옛 페이지', strokes: [], objects: [], bookmarked: false });
  });
  it('실행 취소/다시 실행, 새 편집은 다시 실행 목록을 비운다', () => {
    const h = new History();
    const a = contentOf(newPage('n'));
    const b = { ...a, strokes: [line] };
    h.push(a);
    expect(h.undo(b)).toBe(a);
    expect(h.redo(a)).toBe(b);
    h.undo(b); h.push(a);
    expect(h.canRedo).toBe(false);
  });
  it('종이 5종: 리갈패드는 선택한 색상과 좌측 여백선', () => {
    for (const t of ['blank', 'lined', 'grid', 'dot', 'legal'] as const) expect(paperSpec({ template: t, color: 'white' }, 595, 842)).toBeTruthy();
    const legal = paperSpec({ template: 'legal', color: 'white' }, 595, 842);
    expect(legal.fill).toBe('#ffffff');
    expect(legal.lines.some((l) => l.x1 === 62 && l.x2 === 62)).toBe(true);
  });
  it('양식 용지: 모든 크기·방향에서 용지 안에 그려진다', () => {
    const all = TEMPLATE_GROUPS.flatMap(([, list]) => list);
    expect([...all].sort()).toEqual(Object.keys(TEMPLATE_NAMES).sort());
    for (const t of TEMPLATE_GROUPS[1][1]) for (const size of ['a4', 'a5', 'move'] as const) for (const o of ['portrait', 'landscape'] as const) {
      const { width: w, height: h } = paperDimensions(size, o);
      const s = paperSpec({ template: t, color: 'white' }, w, h);
      expect(s.lines.length).toBeGreaterThan(4);
      for (const l of s.lines) for (const [x, y] of [[l.x1, l.y1], [l.x2, l.y2]]) expect(x >= 0 && x <= w && y >= 0 && y <= h, `${t} ${size} ${o}`).toBe(true);
      for (const r of s.rects) expect(r.w > 0 && r.h > 0 && r.x >= 0 && r.y >= 0 && r.x + r.w <= w && r.y + r.h <= h, `${t} ${size} ${o}`).toBe(true);
    }
  });
  it('만다라트: 핵심 1칸과 세부 목표 8쌍에 배경', () => {
    expect(paperSpec({ template: 'mandalart', color: 'white' }, 595, 842).rects).toHaveLength(17);
  });
});

describe('검색·입력 검증', () => {
  const a = newPage('n', undefined, '가나다사'); a.pdfText = '가 나 전동 공구';
  const b = newPage('n', undefined, '동선'); b.section = '1홀/A전자';
  b.objects = [{ id: 't', type: 'text', x: 0, y: 0, w: 1, h: 1, fontSize: 12, color: '#000000', text: 'Questions for Sample Glasses\n眼鏡' }];
  it('제목·본문·목차·PDF 텍스트를 찾고 띄어쓰기와 대소문자를 무시한다', () => {
    expect(searchPages([a, b], '전동공구')[0]).toMatchObject({ index: 0, field: 'PDF' });
    expect(searchPages([a, b], 'sample glasses')[0]).toMatchObject({ index: 1, field: '본문' });
    expect(searchPages([a, b], 'a전자')[0]).toMatchObject({ index: 1, field: '목차' });
    expect(searchPages([a, b], '眼鏡')).toHaveLength(1);
    expect(searchPages([a, b], '   ')).toEqual([]);
  });
  it('페이지 범위', () => {
    expect(parseRange('3-5, 1, 4', 10)).toEqual([0, 2, 3, 4]);
    expect(() => parseRange('0', 10)).toThrow();
    expect(() => parseRange('9-12', 10)).toThrow();
    expect(() => parseRange('abc', 10)).toThrow();
  });
  it('위험한 주소는 거부한다', () => {
    expect(safeUrl('javascript:alert(1)')).toBeUndefined();
    expect(safeUrl('data:text/html,x')).toBeUndefined();
    expect(safeUrl('example.com/a')).toBe('https://example.com/a');
  });
  it('줄바꿈: 한글은 글자 단위, 영어는 단어 단위, 긴 단어는 분할', () => {
    const m = (s: string) => s.length;
    expect(wrapText('가나다라마', 2, m)).toEqual(['가나', '다라', '마']);
    expect(wrapText('hello world', 7, m)).toEqual(['hello', 'world']);
    expect(wrapText('abcdefgh', 3, m)).toEqual(['abc', 'def', 'gh']);
    expect(wrapText('a\n\nb', 9, m)).toEqual(['a', '', 'b']);
  });
});

describe('자동 저장', () => {
  it('실패를 성공으로 표시하지 않고, 항목을 보관해 재시도한다', async () => {
    vi.useFakeTimers();
    const written: string[] = [];
    let fail = true;
    const states: string[] = [];
    const s = new Saver<{ id: string }>(async (x) => { if (fail) throw new Error('quota'); written.push(x.id); }, (st) => states.push(st), 10, 100);
    s.mark({ id: 'a' });
    await vi.advanceTimersByTimeAsync(20);
    expect(s.state).toBe('failed');
    expect(s.pending).toBe(true);
    expect(states).not.toContain('saved');
    fail = false;
    await vi.advanceTimersByTimeAsync(150);
    expect(written).toEqual(['a']);
    expect(s.state).toBe('saved');
    vi.useRealTimers();
  });
  it('저장 중에 들어온 변경도 flush가 끝까지 저장한다', async () => {
    const written: number[] = [];
    let release!: () => void;
    let first = true;
    const s = new Saver<{ id: string; v: number }>(async (x) => { if (first) { first = false; await new Promise<void>((r) => (release = r)); } written.push(x.v); });
    s.mark({ id: 'a', v: 1 });
    const f1 = s.flush();
    s.mark({ id: 'a', v: 2 });
    const f2 = s.flush();
    release();
    expect(await f1).toBe(true);
    expect(await f2).toBe(true);
    expect(written).toEqual([1, 2]);
    expect(s.pending).toBe(false);
  });
});

describe('직선과 줄 맞춤', () => {
  it('거의 곧은 획만 직선 대상이다', () => {
    expect(isNearlyStraight([0, 0, 0.5, 50, 2, 0.5, 100, 0, 0.5], 40)).toBe(true);
    expect(isNearlyStraight([0, 0, 0.5, 50, 40, 0.5, 100, 0, 0.5], 40)).toBe(false);
    expect(isNearlyStraight([0, 0, 0.5, 10, 0, 0.5], 40)).toBe(false);
  });
  it('수평·수직에 가까우면 맞추고, 기울어진 선은 유지한다', () => {
    expect(linePoints(0, 100, 200, 105).at(-2)).toBe(100);
    expect(linePoints(50, 0, 53, 200).at(-3)).toBe(50);
    expect(linePoints(0, 0, 100, 60).slice(-3, -1)).toEqual([100, 60]);
  });
  it('줄 종이에서 글 기준선이 괘선 바로 위에 놓인다', () => {
    const box = ruledTextBox({ template: 'legal', color: 'yellow' }, 595, 842, 10, 150, 1.35, 3)!;
    expect(box.x).toBe(70);
    for (const row of [0, 5]) {
      const baseline = box.y + 3 + row * box.fontSize * 1.35 + box.fontSize * ((1.35 - 1.448) / 2 + 1.16);
      expect((baseline + 4 - 64) % 24).toBeCloseTo(0, 6);
    }
    expect(ruledTextBox({ template: 'grid', color: 'white' }, 595, 842, 10, 150, 1.35, 3)).toBeUndefined();
  });
});
