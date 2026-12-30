import type { OutlineItem, Page } from '../core/model';
import { outlineBranch, type DropWhere } from '../core/outline';
import { looksAutoTitled, outlineTitle } from '../core/util';
import { canvasBlob, renderPage } from '../render/page';
import { button, h } from './dom';

export interface SidebarCallbacks {
  open: (index: number) => void;
  move: (from: number, to: number) => void;
  add: () => void;
  addOutline: () => void;
  /** 개요 항목 메뉴(수정·위/아래 이동·하위 추가·삭제) */
  outlineMenu: (id: string) => void;
  /** 개요 항목을 끌어서 target의 앞·뒤 또는 하위로 옮긴다 */
  moveOutline: (id: string, target: string, where: DropWhere) => void;
  /** 현재 쪽의 태그를 편집한다 */
  editTags: () => void;
  pageMenu: (index: number) => void;
}
const ITEM = 156;
type Tab = 'thumbs' | 'toc' | 'tags' | 'marks';

/** 썸네일(가상 목록·지연 생성) / 개요(플렉슬 스타일 접기·계층 트리) / 태그 / 북마크 */
export class Sidebar {
  private tab: Tab = 'thumbs';
  private activeTag: string | null = null;
  private collapsed = new Set<string>();
  private list = h('div', { class: 'side-list' });
  private tabs = h('div', { class: 'side-tabs', role: 'tablist' });
  private pages: Page[] = [];
  private outline: OutlineItem[] = [];
  private current = 0;
  private thumbs = new Map<string, { stamp: number; url: string }>();
  private wanted: Page[] = [];
  private rendering = false;
  private pumpTimer: ReturnType<typeof setTimeout> | undefined;
  private alive = true;
  private visible = new Map<string, HTMLImageElement>();
  private drag: { from: number; to: number } | null = null;
  private outlineDrag = false;
  private marker = h('div', { class: 'drop-marker' });
  private addBtn: HTMLButtonElement;

  constructor(host: HTMLElement, private cb: SidebarCallbacks, private readonly: () => boolean) {
    this.addBtn = button('+ 페이지', () => (this.tab === 'toc' ? cb.addOutline() : this.tab === 'tags' ? cb.editTags() : cb.add()), { class: 'add-page' });
    host.replaceChildren(this.tabs, this.list, this.addBtn);
    this.list.addEventListener('scroll', () => { if (this.tab === 'thumbs') this.renderThumbs(); }, { passive: true });
  }
  destroy(): void {
    this.alive = false;
    clearTimeout(this.pumpTimer);
    for (const t of this.thumbs.values()) URL.revokeObjectURL(t.url);
    this.thumbs.clear();
  }
  /** 예약된 썸네일 갱신을 멈춘다. 다음 update()에서 다시 예약된다 */
  pause(): void { clearTimeout(this.pumpTimer); }
  update(pages: Page[], current: number, reveal = false, outline: OutlineItem[] = []): void {
    this.pages = pages;
    this.current = current;
    this.outline = outline;
    this.render();
    if (reveal) this.reveal();
  }
  reveal(): void {
    if (this.tab === 'thumbs') {
      const top = this.current * ITEM;
      if (top < this.list.scrollTop || top + ITEM > this.list.scrollTop + this.list.clientHeight) this.list.scrollTop = top - this.list.clientHeight / 2 + ITEM / 2;
      this.renderThumbs();
    } else this.list.querySelector('.current')?.scrollIntoView({ block: 'nearest' });
  }
  private render(): void {
    if (this.outlineDrag) return; // 끄는 중에 줄을 새로 만들면 손잡이가 사라진다. 놓을 때 다시 그린다
    this.tabs.replaceChildren(...([['thumbs', '썸네일'], ['toc', '개요'], ['tags', '태그'], ['marks', '북마크']] as [Tab, string][]).map(([id, label]) =>
      button(label, () => { this.tab = id; this.list.scrollTop = 0; this.render(); this.reveal(); }, { role: 'tab', 'aria-selected': String(this.tab === id) })));
    this.addBtn.textContent = this.tab === 'toc' ? '+ 개요 추가' : this.tab === 'tags' ? '+ 이 쪽에 태그' : '+ 페이지';
    this.addBtn.hidden = this.tab === 'marks' || (this.tab === 'tags' && this.readonly());
    if (this.tab === 'thumbs') return this.renderThumbs();
    this.visible.clear();
    const rows: HTMLElement[] = [];
    const row = (title: string, i: number, depth: number, header = false, edit?: () => void) => {
      const b = button('', () => this.cb.open(i), { class: `toc-row${header ? ' toc-section' : ''}${i === this.current ? ' current' : ''}`, style: `padding-left:${10 + depth * 16}px` });
      b.append(h('span', { class: 'toc-title' }, title), h('span', { class: 'toc-num' }, String(i + 1)));
      if (!edit || this.readonly()) return b;
      return h('div', { class: 'toc-item' }, b, button('✎', edit, { class: 'toc-edit', title: '이름 고치기', 'aria-label': `${title} 이름 고치기` }));
    };
    if (this.tab === 'marks') {
      this.pages.forEach((p, i) => { if (p.bookmarked) rows.push(row(p.title || `${i + 1}쪽`, i, 0)); });
      if (!rows.length) rows.push(h('p', { class: 'muted pad' }, '북마크한 페이지가 없습니다. 상단의 ☆ 버튼으로 추가하세요.'));
    } else if (this.tab === 'tags') {
      const counts = new Map<string, number>();
      for (const p of this.pages) for (const t of p.tags ?? []) counts.set(t, (counts.get(t) ?? 0) + 1);
      if (this.activeTag && !counts.has(this.activeTag)) this.activeTag = null;
      const allTags = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'ko'));
      if (allTags.length) {
        rows.push(h('div', { class: 'tag-chips' },
          button(`전체 (${this.pages.filter((p) => (p.tags?.length ?? 0) > 0).length})`, () => { this.activeTag = null; this.render(); }, { class: 'tag-chip', 'aria-pressed': String(this.activeTag === null) }),
          ...allTags.map(([t, cnt]) => button(`#${t} (${cnt})`, () => { this.activeTag = this.activeTag === t ? null : t; this.render(); }, { class: 'tag-chip', 'aria-pressed': String(this.activeTag === t) }))));
        this.pages.forEach((p, i) => {
          const tags = p.tags ?? [];
          if (!tags.length || (this.activeTag && !tags.includes(this.activeTag))) return;
          const b = button('', () => this.cb.open(i), { class: `toc-row${i === this.current ? ' current' : ''}` });
          b.append(
            h('span', { class: 'toc-title' },
              h('div', {}, outlineTitle(p) || p.title || `${i + 1}쪽`),
              h('div', { class: 'tag-badges' }, ...tags.map((t) => h('span', { class: 'tag-badge' }, `#${t}`)))),
            h('span', { class: 'toc-num' }, String(i + 1)));
          rows.push(b);
        });
      } else {
        rows.push(h('p', { class: 'muted pad' }, '태그가 붙은 페이지가 없습니다. 상단 "🏷 태그" 버튼이나 아래 "+ 이 쪽에 태그"로 키워드 태그를 붙여 보세요.'));
      }
    } else {
      // 플렉슬 스타일 개요 트리: 상위 항목 접기/펼치기(⌄/›), 페이지 번호 우측 정렬, 자유 순서
      const pageIdx = new Map(this.pages.map((p, i) => [p.id, i]));
      const valid = this.outline.filter((it) => pageIdx.has(it.pageId));
      const validIds = new Set(valid.map((it) => it.id));
      const childrenOf = new Map<string, OutlineItem[]>();
      for (const it of valid) {
        const pid = it.parentId && validIds.has(it.parentId) ? it.parentId : '';
        const arr = childrenOf.get(pid);
        if (arr) arr.push(it); else childrenOf.set(pid, [it]);
      }
      const seen = new Set<string>();
      const walk = (parentId: string, depth: number) => {
        for (const it of childrenOf.get(parentId) ?? []) {
          if (seen.has(it.id)) continue;
          seen.add(it.id);
          const kids = childrenOf.get(it.id) ?? [];
          const hasKids = kids.length > 0;
          const isCollapsed = this.collapsed.has(it.id);
          const idx = pageIdx.get(it.pageId)!;
          const toggle = hasKids
            ? button(isCollapsed ? '›' : '⌄', () => {
                if (isCollapsed) this.collapsed.delete(it.id); else this.collapsed.add(it.id);
                this.render();
              }, { class: 'toc-toggle', 'aria-label': isCollapsed ? '펼치기' : '접기' })
            : h('span', { class: 'toc-spacer' });
          const b = button('', () => this.cb.open(idx), { class: `toc-row${hasKids ? ' toc-section' : ''}${idx === this.current ? ' current' : ''}` });
          b.append(h('span', { class: 'toc-title' }, it.title), h('span', { class: 'toc-num' }, String(idx + 1)));
          const handle = this.readonly() ? null : h('span', { class: 'handle toc-handle', title: '끌어서 옮기기', 'aria-hidden': 'true' }, '≡');
          handle?.addEventListener('pointerdown', (e) => this.startOutlineDrag(e, it.id));
          const itemEl = h('div', { class: 'toc-item', style: `padding-left:${depth * 18}px`, 'data-outline': it.id, 'data-parent': parentId }, toggle, b, handle,
            this.readonly() ? null : button('⋯', () => this.cb.outlineMenu(it.id), { class: 'toc-edit', title: '개요 관리', 'aria-label': `${it.title} 개요 관리` }));
          rows.push(itemEl);
          if (hasKids && !isCollapsed) walk(it.id, Math.min(4, depth + 1));
        }
      };
      walk('', 0);
      const legacy = this.pages.filter((p) => looksAutoTitled(p)).length;
      if (legacy > 5 && legacy > this.pages.filter((p) => p.pdf).length * 0.6) rows.unshift(h('p', { class: 'muted pad' }, `자동으로 붙은 제목이 ${legacy}개 섞여 있습니다. 더보기 → "개요 정리"로 PDF 목차만 남길 수 있습니다.`));
      if (!rows.length) rows.push(h('p', { class: 'muted pad' }, '개요가 없습니다. 쪽을 연 뒤 아래 "+ 개요 추가"를 눌러 상위/하위 개요를 만들어 보세요.'));
    }
    this.list.replaceChildren(...rows);
  }
  private renderThumbs(): void {
    if (this.drag || !this.list.clientHeight) return; // 접혀 있으면 만들지 않는다
    const height = this.list.clientHeight;
    const first = Math.max(0, Math.floor(this.list.scrollTop / ITEM) - 2);
    const last = Math.min(this.pages.length, Math.ceil((this.list.scrollTop + height) / ITEM) + 2);
    const spacer = h('div', { class: 'spacer', style: `height:${this.pages.length * ITEM}px` });
    this.visible.clear();
    this.wanted = [];
    for (let i = first; i < last; i++) {
      const p = this.pages[i];
      const img = h('img', { alt: '', draggable: 'false' });
      const cached = this.thumbs.get(p.id);
      if (cached) img.src = cached.url;
      if (cached?.stamp !== p.updatedAt) this.wanted.push(p);
      this.visible.set(p.id, img);
      const handle = h('span', { class: 'handle', title: '끌어서 순서 변경', 'aria-label': '순서 변경 손잡이' }, '≡');
      const item = h('div', { class: `thumb${i === this.current ? ' current' : ''}`, style: `top:${i * ITEM}px`, 'data-index': i },
        h('button', { type: 'button', class: 'thumb-open', onclick: () => this.cb.open(i), 'aria-label': `${i + 1}쪽 ${p.title}` }, h('span', { class: 'thumb-box' }, img)),
        h('div', { class: 'thumb-meta' },
          h('span', { class: 'thumb-title' }, `${i + 1}${p.bookmarked ? ' ★' : ''} ${p.title}`),
          button('⋯', () => this.cb.pageMenu(i), { class: 'icon', 'aria-label': `${i + 1}쪽 메뉴` }), handle));
      handle.addEventListener('pointerdown', (e) => this.startDrag(e, i, handle));
      spacer.append(item);
    }
    spacer.append(this.marker);
    this.marker.hidden = true;
    const top = this.list.scrollTop;
    this.list.replaceChildren(spacer);
    this.list.scrollTop = top;
    // 필기 중 지연을 막기 위해, 이미 있는 썸네일의 갱신은 입력이 멈춘 뒤에 한다
    clearTimeout(this.pumpTimer);
    const missing = this.wanted.some((p) => !this.thumbs.has(p.id));
    this.pumpTimer = setTimeout(() => void this.pump(), missing ? 30 : 1500);
  }
  private startDrag(e: PointerEvent, from: number, handle: HTMLElement): void {
    if (this.readonly()) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    this.drag = { from, to: from };
    let y = e.clientY;
    const update = () => {
      if (!this.drag) return;
      const r = this.list.getBoundingClientRect();
      if (y < r.top + 40) this.list.scrollTop -= 12;
      else if (y > r.bottom - 40) this.list.scrollTop += 12;
      this.drag.to = Math.max(0, Math.min(this.pages.length, Math.round((y - r.top + this.list.scrollTop) / ITEM)));
      this.marker.hidden = false;
      this.marker.style.top = `${this.drag.to * ITEM - 2}px`;
    };
    const timer = setInterval(update, 40);
    const end = (ev: PointerEvent) => {
      clearInterval(timer);
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', end);
      handle.removeEventListener('pointercancel', end);
      const d = this.drag;
      this.drag = null;
      this.marker.hidden = true;
      const to = d && d.to > d.from ? d.to - 1 : d?.to;
      if (ev.type === 'pointerup' && d && to !== undefined && to !== d.from) this.cb.move(d.from, to);
      else this.renderThumbs();
    };
    const move = (ev: PointerEvent) => { y = ev.clientY; update(); };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  }
  /** 줄의 위·아래 끝에 놓으면 그 앞·뒤로, 가운데에 놓으면 그 하위로 옮긴다 */
  private startOutlineDrag(e: PointerEvent, id: string): void {
    if (this.readonly() || this.outlineDrag || e.button !== 0) return;
    e.preventDefault();
    this.outlineDrag = true;
    const rows = [...this.list.querySelectorAll<HTMLElement>('.toc-item[data-outline]')];
    const branch = outlineBranch(this.outline, id);
    const mine = rows.filter((r) => branch.has(r.dataset.outline!));
    mine.forEach((r) => r.classList.add('dragging'));
    let y = e.clientY;
    let drop: { target: string; where: DropWhere } | null = null;
    let marked: HTMLElement | undefined;
    const mark = (row?: HTMLElement, where?: DropWhere) => {
      marked?.classList.remove('drop-before', 'drop-after', 'drop-inside');
      marked = row;
      if (row && where) row.classList.add(`drop-${where}`);
    };
    const update = () => {
      const box = this.list.getBoundingClientRect();
      if (y < box.top + 40) this.list.scrollTop -= 12;
      else if (y > box.bottom - 40) this.list.scrollTop += 12;
      drop = null;
      if (!rows.length) return;
      const at = rows.findIndex((r) => y < r.getBoundingClientRect().bottom);
      const i = at < 0 ? rows.length - 1 : at;
      const row = rows[i], r = row.getBoundingClientRect();
      const target = row.dataset.outline!;
      if (branch.has(target)) return mark();
      const part = (y - r.top) / r.height;
      const where: DropWhere = part < 0.3 ? 'before' : part > 0.7 ? 'after' : 'inside';
      // 펼친 상위 항목의 바로 아래에 놓으면 보이는 자리 그대로 첫 하위가 된다
      const child = where === 'after' && rows[i + 1]?.dataset.parent === target ? rows[i + 1].dataset.outline! : undefined;
      if (child !== id) drop = child ? { target: child, where: 'before' } : { target, where };
      mark(drop ? row : undefined, where);
    };
    const timer = setInterval(update, 40);
    const move = (ev: PointerEvent) => { if (ev.pointerId === e.pointerId) { y = ev.clientY; update(); } };
    const end = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return;
      clearInterval(timer);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      this.outlineDrag = false;
      mark();
      mine.forEach((r) => r.classList.remove('dragging'));
      if (!this.alive) return;
      if (ev.type === 'pointerup' && drop) {
        if (drop.where === 'inside') this.collapsed.delete(drop.target); // 옮긴 결과가 보이게 펼친다
        this.cb.moveOutline(id, drop.target, drop.where);
      }
      this.render();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  }
  /** 보이는 썸네일만 하나씩 생성하고 최근 80개만 보관 */
  private async pump(): Promise<void> {
    if (this.rendering) return;
    this.rendering = true;
    try {
      let p: Page | undefined;
      while (this.alive && (p = this.wanted.shift())) {
        if (!this.visible.has(p.id)) continue;
        const stamp = p.updatedAt;
        try {
          const canvas = await renderPage(p, Math.min(200 / p.width, 220 / p.height));
          const url = URL.createObjectURL(await canvasBlob(canvas));
          canvas.width = canvas.height = 0;
          if (!this.alive) { URL.revokeObjectURL(url); break; }
          const old = this.thumbs.get(p.id);
          this.thumbs.delete(p.id);
          this.thumbs.set(p.id, { stamp, url });
          const img = this.visible.get(p.id);
          if (img) img.src = url;
          if (old) URL.revokeObjectURL(old.url);
          while (this.thumbs.size > 80) {
            const [id, t] = this.thumbs.entries().next().value!;
            URL.revokeObjectURL(t.url);
            this.thumbs.delete(id);
          }
        } catch (e) { console.warn('썸네일 생성 실패', e); }
      }
    } finally { this.rendering = false; }
  }
}
