import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { describe, expect, it } from 'vitest';
import { searchPages } from '../src/core/search';
import { contentOf, newNotebook, newPage, resizeContent, type BoxObject, type TextObject } from '../src/core/model';
import { validateNotebook } from '../src/core/backup';
import { exportPdf } from '../src/pdf/export';
import { boxFill, boxFrame, boxFromDrag, boxText, fitBoxFont, hitObject } from '../src/render/box';

const box: BoxObject = { id: 'b', type: 'box', x: 100, y: 100, w: 200, h: 100, color: '#d92d20', lineWidth: 4 };
const text: TextObject = { id: 't', type: 'text', x: 150, y: 130, w: 60, h: 30, text: '글', fontSize: 14, color: '#111111' };

describe('상자 도형', () => {
  it('어느 방향으로 끌어도 같은 상자가 되고 종이 밖으로 나가지 않는다', () => {
    const r = { x: 10, y: 20, w: 90, h: 60 };
    expect(boxFromDrag({ x: 10, y: 20 }, { x: 100, y: 80 }, 500, 500)).toEqual(r);
    expect(boxFromDrag({ x: 100, y: 80 }, { x: 10, y: 20 }, 500, 500)).toEqual(r);
    expect(boxFromDrag({ x: 400, y: 400 }, { x: 900, y: -50 }, 500, 500)).toEqual({ x: 400, y: 0, w: 100, h: 400 });
  });
  it('상자 안의 글을 먼저 고르고, 테두리나 빈 안쪽은 상자를 고른다', () => {
    const objects = [text, box];
    expect(hitObject(objects, { x: 170, y: 145 }, 1)?.id).toBe('t');
    expect(hitObject(objects, { x: 101, y: 150 }, 1)?.id).toBe('b');
    expect(hitObject(objects, { x: 270, y: 150 }, 1)?.id).toBe('b');
    expect(hitObject(objects, { x: 400, y: 150 }, 1)).toBeUndefined();
  });
  it('글 한 줄을 딱 맞게 감싼 상자에서도 글을 고를 수 있다', () => {
    const tight: BoxObject = { ...box, x: 146, y: 126, w: 68, h: 30, lineWidth: 2.5 };
    for (const y of [134, 141, 148]) expect(hitObject([text, tight], { x: 180, y }, 1)?.id).toBe('t');
    expect(hitObject([text, tight], { x: 180, y: 127 }, 1)?.id).toBe('b');
  });
  it('선이 상자보다 두꺼워도 크기가 음수가 되지 않는다', () => {
    const f = boxFrame({ ...box, w: 8, h: 8, lineWidth: 16 });
    expect(f.w).toBeGreaterThan(0);
    expect(f.h).toBeGreaterThan(0);
  });
  it('종이 크기를 바꾸면 두께도 같은 비율로 바뀐다', () => {
    const p = { ...newPage('n'), width: 400, height: 400, objects: [box] };
    expect(resizeContent(contentOf(p), 200, 200).objects[0]).toMatchObject({ w: 100, h: 50, lineWidth: 2 });
  });
  it('동기화·백업 검증을 통과하고, 잘못된 값은 거른다', () => {
    const n = newNotebook('x');
    const check = (o: unknown) => validateNotebook({ notebook: n, pages: [{ ...newPage(n.id), objects: [o] }] }, n.id, new Set());
    expect(check(box).pages[0].objects[0]).toEqual(box);
    expect(() => check({ ...box, lineWidth: 'x' })).toThrow();
    expect(() => check({ ...box, color: 'red;x' })).toThrow();
  });
  it('PDF에 채우지 않은 선으로 출력된다', async () => {
    const p = { ...newPage('n'), objects: [box] };
    const r = await exportPdf([p], { loadAsset: async () => { throw new Error(); }, loadFont: async () => { throw new Error(); } });
    const ops = await (await (await getDocument({ data: r.bytes }).promise).getPage(1)).getOperatorList();
    const i = ops.fnArray.lastIndexOf(OPS.setLineWidth);
    expect(ops.argsArray[i][0]).toBe(4);
    expect(ops.fnArray.slice(i).some((f: number) => f === OPS.fill || f === OPS.fillStroke)).toBe(false);
  });

  // 글자 하나가 글자 크기만큼 넓다고 본다
  const measure = (size: number) => (t: string) => [...t].length * size;
  const filled: BoxObject = { ...box, fill: 'white', text: '애질리티', fontSize: 20 };

  it('채우거나 글을 쓴 상자는 밑의 글보다 먼저 고른다', () => {
    for (const b of [{ ...box, fill: 'white' as const }, { ...box, text: '글' }]) expect(hitObject([text, b], { x: 170, y: 145 }, 1)?.id).toBe('b');
    expect(hitObject([filled, text], { x: 170, y: 145 }, 1)?.id).toBe('t');
  });
  it('연한 색은 테두리 색을 옅게 한 불투명한 색이다', () => {
    expect(boxFill(box)).toBeUndefined();
    expect(boxFill({ ...box, fill: 'white' })).toBe('#ffffff');
    expect(boxFill({ ...box, fill: 'tint', color: '#000000' })).toBe('#e0e0e0');
  });
  it('글은 상자 한가운데에 놓이고 상자를 따라 움직인다', () => {
    const t = boxText(filled, measure);
    expect(t.x + t.w / 2).toBeCloseTo(200);
    expect(t.y + t.h / 2).toBeCloseTo(150);
    const moved = boxText({ ...filled, x: 300, y: 400 }, measure);
    expect([moved.x - t.x, moved.y - t.y]).toEqual([200, 300]);
  });
  it('글자 크기는 상자에 들어가게 줄이되, 들어가면 그대로 둔다', () => {
    expect(fitBoxFont(filled, measure)).toBe(20);
    const narrow = fitBoxFont({ ...filled, w: 72 }, measure);
    expect(narrow * 4).toBeLessThanOrEqual(72 - 8 - 6); // 한 줄 유지
    const long = { ...filled, text: '가'.repeat(200) };
    const size = fitBoxFont(long, measure);
    expect(size).toBeLessThan(20);
    expect(boxText({ ...long, fontSize: size }, measure).h).toBeLessThanOrEqual(100);
  });
  it('채우기·글·연결이 검증을 통과하고 잘못된 값은 거른다', () => {
    const n = newNotebook('x');
    const check = (o: unknown) => validateNotebook({ notebook: n, pages: [{ ...newPage(n.id), objects: [o] }] }, n.id, new Set()).pages[0].objects[0];
    const full = { ...filled, textColor: '#111111', pageId: 'p2', bold: true };
    expect(check(full)).toEqual(full);
    for (const bad of [{ fill: 'url(x)' }, { text: 3 }, { fontSize: -1 }, { fontSize: undefined }, { textColor: 'red' }, { pageId: {} }]) expect(() => check({ ...full, ...bad })).toThrow();
  });
  it('상자 안의 글도 검색된다', () => {
    expect(searchPages([{ ...newPage('n'), objects: [filled] }], '애질')).toHaveLength(1);
  });
  it('PDF에 채우기와 가운데 맞춘 글이 나온다', async () => {
    const font = new Uint8Array(readFileSync('node_modules/@expo-google-fonts/noto-sans-kr/400Regular/NotoSansKR_400Regular.ttf'));
    const p = { ...newPage('n'), objects: [{ ...text, x: 105, y: 110, w: 190, text: '밑에 깔린 글 0502' }, filled, { ...filled, id: 'c', y: 250, fill: 'tint' as const, text: '**애질**\n__리티__', fontSize: 28, textColor: '#d92d20' }] };
    const r = await exportPdf([p], { loadAsset: async () => { throw new Error(); }, loadFont: async () => font });
    mkdirSync('test-output', { recursive: true });
    writeFileSync('test-output/box-sample.pdf', r.bytes);
    const items = (await (await (await getDocument({ data: r.bytes.slice() }).promise).getPage(1)).getTextContent()).items as { str: string; transform: number[]; width: number }[];
    const it = items.find((x) => x.str === '애질리티')!;
    expect(it.transform[4] + it.width / 2).toBeCloseTo(200, 0);
  });
});
