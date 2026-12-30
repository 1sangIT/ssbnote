import { describe, expect, it } from 'vitest';
import type { OutlineItem } from '../src/core/model';
import { moveOutline } from '../src/core/outline';

const item = (id: string, parentId?: string): OutlineItem => ({ id, title: id, pageId: `p-${id}`, ...(parentId ? { parentId } : {}) });
// A(a1, a2(x)) B C
const items = [item('A'), item('a1', 'A'), item('a2', 'A'), item('x', 'a2'), item('B'), item('C')];
const tree = (list: OutlineItem[] | null, parent?: string): string =>
  list ? list.filter((x) => x.parentId === parent).map((x) => { const kids = tree(list, x.id); return kids ? `${x.id}(${kids})` : x.id; }).join(' ') : 'null';

describe('개요 끌어 옮기기', () => {
  it('같은 단계에서 앞뒤로 옮기고 하위 항목이 따라온다', () => {
    expect(tree(items)).toBe('A(a1 a2(x)) B C');
    expect(tree(moveOutline(items, 'C', 'A', 'before'))).toBe('C A(a1 a2(x)) B');
    expect(tree(moveOutline(items, 'A', 'B', 'after'))).toBe('B A(a1 a2(x)) C');
    expect(tree(moveOutline(items, 'a2', 'a1', 'before'))).toBe('A(a2(x) a1) B C');
  });
  it('다른 항목의 하위로 넣거나 밖으로 뺀다', () => {
    expect(tree(moveOutline(items, 'B', 'A', 'inside'))).toBe('A(a1 a2(x) B) C');
    expect(tree(moveOutline(items, 'C', 'a1', 'after'))).toBe('A(a1 C a2(x)) B');
    const out = moveOutline(items, 'a2', 'B', 'before');
    expect(tree(out)).toBe('A(a1) a2(x) B C');
    expect(out!.find((x) => x.id === 'a2')).not.toHaveProperty('parentId');
  });
  it('자기 자신·자기 하위로는 못 옮기고, 제자리면 바꾸지 않으며, 원본을 고치지 않는다', () => {
    const before = structuredClone(items);
    for (const [id, to, where] of [['A', 'A', 'inside'], ['A', 'x', 'inside'], ['A', 'a1', 'before'], ['B', 'A', 'after'], ['B', 'C', 'before'], ['a2', 'A', 'inside'], ['없음', 'A', 'after']] as const) {
      expect(moveOutline(items, id, to, where)).toBeNull();
    }
    moveOutline(items, 'B', 'A', 'inside');
    expect(items).toEqual(before);
  });
});
