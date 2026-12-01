import type { PageContent } from './model';

/** 불변 PageContent 스냅샷 기반 실행 취소. 바뀌지 않은 배열은 참조를 공유하므로 메모리 부담이 작다. */
export class History {
  private past: PageContent[] = [];
  private future: PageContent[] = [];
  constructor(private limit = 100) {}
  push(before: PageContent): void {
    this.past.push(before);
    if (this.past.length > this.limit) this.past.shift();
    this.future = [];
  }
  undo(current: PageContent): PageContent | undefined {
    const prev = this.past.pop();
    if (prev) this.future.push(current);
    return prev;
  }
  redo(current: PageContent): PageContent | undefined {
    const next = this.future.pop();
    if (next) this.past.push(current);
    return next;
  }
  get canUndo() { return this.past.length > 0; }
  get canRedo() { return this.future.length > 0; }
}
