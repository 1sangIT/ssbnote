import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { describe, expect, it } from 'vitest';
import { contentOf, newNotebook, newPage, resizeContent, type BoxObject, type TextObject } from '../src/core/model';
import { validateNotebook } from '../src/core/backup';
import { exportPdf } from '../src/pdf/export';
import { boxFrame, boxFromDrag, hitObject } from '../src/render/box';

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
});
