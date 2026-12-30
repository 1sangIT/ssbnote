import type { OutlineItem } from './model';

export type DropWhere = 'before' | 'after' | 'inside';

/** id와 그 아래 모든 항목 */
export function outlineBranch(items: OutlineItem[], id: string): Set<string> {
  const branch = new Set([id]);
  for (let size = 0; size !== branch.size;) {
    size = branch.size;
    for (const it of items) if (it.parentId && branch.has(it.parentId)) branch.add(it.id);
  }
  return branch;
}

/**
 * 개요 항목을 target의 앞·뒤(같은 단계) 또는 안(하위의 맨 끝)으로 옮긴다. 하위 항목은 parentId로 따라온다.
 * 자기 자신이나 자기 하위로는 옮길 수 없다. 바뀌는 것이 없으면 null. 원본은 고치지 않는다.
 */
export function moveOutline(items: OutlineItem[], id: string, targetId: string, where: DropWhere): OutlineItem[] | null {
  const from = items.find((x) => x.id === id), target = items.find((x) => x.id === targetId);
  if (!from || !target || outlineBranch(items, id).has(targetId)) return null;
  const parentId = where === 'inside' ? target.id : target.parentId;
  const moved: OutlineItem = { ...from, parentId };
  if (!parentId) delete moved.parentId;
  const next = items.filter((x) => x !== from);
  next.splice(where === 'inside' ? next.length : next.indexOf(target) + (where === 'after' ? 1 : 0), 0, moved);
  const siblings = (list: OutlineItem[]) => list.filter((x) => x.parentId === parentId).map((x) => x.id).join('\n');
  return from.parentId === parentId && siblings(items) === siblings(next) ? null : next;
}
