import { atomicWrite, copyPagesTo, getAsset, getDeletedPages, getNotebook, getPages, listNotebooks, purgePage, putAsset, putNotebook, putPage } from '../core/db';
import { History } from '../core/history';
import { clonePage, contentOf, newPage, paperDimensions, resizeContent, uid, type PaperPreset, type BoxFill, type BoxObject, type LinkObject, type Notebook, type OutlineItem, type Page, type PageContent, type PageObject, type TextObject } from '../core/model';
import { Saver, type SaveState } from '../core/saver';
import { searchPages } from '../core/search';
import { moveOutline } from '../core/outline';
import { looksAutoTitled, outlineTitle, parseRange, safeUrl } from '../core/util';
import { outlineByPage } from '../pdf/import';
import { openPdf } from '../pdf/pdfjs';
import { renderPage } from '../render/page';
import { BOX_WIDTH_RANGE } from '../render/box';
import { LINE_HEIGHT, TEXT_PAD, layoutText } from '../render/text';
import { button, confirmDialog, h, menu, modal, promptDialog, run, select, toast } from './dom';
import { backupFlow, exportPdfFlow, importPdfFlow, pickFile, prepareImage } from './files';
import { paperDialog, presetFieldsWithPreview } from './paperDialog';
import { ERASER_SIZES, HL_COLORS, HL_SIZES, PEN_COLORS, PEN_SIZES, saveSettings, selectPen, setPenStyle, settings, type Mode, type Tool } from './settings';
import { settingsDialog } from './settingsDialog';
import { Sidebar } from './sidebar';
import { Stage } from './stage';
import { APP_VERSION, checkForUpdate } from './updater';

export async function openEditor(root: HTMLElement, notebookId: string): Promise<{ close: () => Promise<void> }> {
  const loaded = await getNotebook(notebookId);
  if (!loaded || loaded.deletedAt) { location.hash = '#/'; return { close: async () => {} }; }
  const notebook: Notebook = loaded;

  // 같은 노트북을 두 탭에서 편집해 덮어쓰는 것을 방지
  let release = () => {};
  let readonly = false;
  if (navigator.locks) {
    readonly = !(await new Promise<boolean>((got) => {
      void navigator.locks.request(`tour-note:${notebook.id}`, { ifAvailable: true }, (lock) => {
        got(!!lock);
        return lock ? new Promise<void>((done) => (release = done)) : undefined;
      });
    }));
  }

  const pages = await getPages(notebook);
  if (!pages.length) pages.push(newPage(notebook.id, notebook.defaultPaper));
  const order = () => pages.map((p) => p.id);
  let index = Math.max(0, pages.findIndex((p) => p.id === notebook.lastPageId));
  const histories = new Map<string, History>();
  const history = (p: Page) => { let x = histories.get(p.id); if (!x) histories.set(p.id, (x = new History())); return x; };
  const page = () => pages[index];

  const status = h('span', { class: 'save-status', role: 'status' }, readonly ? '읽기 전용' : '저장됨');
  let warned = false;
  let quiet = false; // E-Ink 연속 필기 중에는 상태 글자를 바꾸지 않는다(실패는 바로 알린다)
  const onSave = (_: SaveState, error?: unknown) => {
    const states = [pageSaver.state, bookSaver.state];
    const state: SaveState = states.includes('failed') ? 'failed' : states.includes('saving') ? 'saving' : 'saved';
    if (quiet && state !== 'failed') return;
    status.dataset.state = state;
    status.textContent = state === 'saving' ? '저장 중…' : state === 'saved' ? '저장됨' : '저장 실패!';
    if (state === 'failed' && !warned) {
      warned = true;
      const quota = (error as DOMException)?.name === 'QuotaExceededError';
      modal('저장에 실패했습니다', h('p', {}, `${quota ? '저장 공간이 부족합니다. ' : ''}변경 내용이 아직 저장되지 않았습니다. 이 화면을 닫지 마세요. 자동으로 다시 시도합니다. 공간을 확보하거나 "더보기 → PDF 내보내기"로 내용을 보존하세요.`));
    }
    if (state === 'saved') warned = false;
  };
  const pageSaver: Saver<Page> = new Saver<Page>(putPage, onSave);
  const bookSaver: Saver<Notebook> = new Saver<Notebook>(putNotebook, onSave);
  const touchBook = () => { notebook.pageOrder = order(); if (!readonly) bookSaver.mark(notebook); };
  const flush = async () => {
    const ok = await pageSaver.flush();
    const ok2 = await bookSaver.flush();
    return ok && ok2;
  };

  // ---------- 화면 ----------
  const title = button(notebook.name, () => showPageProps(), { class: 'nb-title', title: '페이지 속성 (개요·목차)' });
  const tagBtn = button('🏷 태그', () => void tagDialog(), { class: 'tag-btn', title: '이 페이지의 키워드 태그 관리' });
  const markBtn = button('☆', () => toggleBookmark(), { class: 'icon', 'aria-label': '북마크' });
  const sideEl = h('aside', { class: 'sidebar' });
  const stageEl = h('div', {});
  const toolbar = h('div', { class: 'toolbar', role: 'toolbar' });
  const selbar = h('div', { class: 'selbar', hidden: true });
  const pageLabel = button('', () => void gotoDialog(), { class: 'page-label' });
  // 화면 고정(자물쇠): 켜 두면 두 손가락·휠·확대 버튼으로 화면이 바뀌지 않는다
  const viewFree = () => { if (!stage.viewLocked) return true; toast('화면이 고정되어 있습니다. 🔒를 눌러 풀 수 있습니다.'); return false; };
  const lockBtns: HTMLButtonElement[] = [];
  const makeLock = (cls = 'icon') => {
    const b = button('🔓', () => setViewLock(!stage.viewLocked), { class: cls, title: '화면 고정(확대·이동 막기) 켜기/끄기', 'aria-label': '화면 고정' });
    lockBtns.push(b);
    return b;
  };
  function setViewLock(on: boolean) {
    stage.viewLocked = on;
    for (const b of lockBtns) { b.textContent = on ? '🔒' : '🔓'; b.setAttribute('aria-pressed', String(on)); b.setAttribute('aria-label', on ? '화면 고정 풀기' : '화면 고정'); b.classList.toggle('active', on); }
    toast(on ? '화면을 고정했습니다. 확대·이동이 막힙니다.' : '화면 고정을 풀었습니다.');
  }
  const zoomLabel = button('100%', () => { if (viewFree()) stage.fit(); }, { title: '화면에 맞춤' });
  const prevBtn = button('‹ 이전', () => go(index - 1));
  const nextOrAdd = () => { if (index === pages.length - 1) void newPageAfterLast(true); else go(index + 1); };
  const nextBtn = button('다음 ›', nextOrAdd);
  const searchPanel = h('div', { class: 'search-panel', hidden: true });
  // 넓게 보기에서만 쓰는 작은 막대. 위·아래 막대를 모두 감추고 꼭 필요한 것만 남긴다
  const focusTool = button('펜', () => app.classList.toggle('tools-open'), { title: '도구 열기·닫기' });
  // 넓게 보기에서도 한 번에 펜 두 자루를 바꿔 쓴다
  const focusPens = [0, 1].map((i) => button(`${i + 1}`, () => { selectPen(i); setTool('pen', 'pen'); }, { class: 'icon pen-slot focus-pen', 'aria-label': `펜 ${i + 1}`, title: `펜 ${i + 1}` }));
  const focusUndo = button('↶', () => undo(), { class: 'icon', 'aria-label': '되돌리기' });
  const focusPage = button('', () => void gotoDialog(), { class: 'focus-page', title: '페이지 이동' });
  const focusPrev = button('‹', () => go(index - 1), { class: 'icon', 'aria-label': '앞 쪽' });
  const focusNext = button('›', nextOrAdd, { class: 'icon', 'aria-label': '뒤 쪽' });
  let wide = false;
  const focusFit = button('폭', () => { if (!viewFree()) return; wide = !wide; if (wide) stage.fitWidth(); else stage.fit(); focusFit.textContent = wide ? '쪽' : '폭'; }, { class: 'icon', title: '폭 맞춤 / 한 쪽 보기' });
  const focusFold = button('»', () => foldFocusBar(), { class: 'icon focus-fold', 'aria-label': '막대 접기' });
  // 넓게 보기에서도 인덱스(개요)·검색을 바로 연다
  const focusIndex = button('☰', () => toggleFocusIndex(), { class: 'icon', 'aria-label': '인덱스', title: '인덱스 열기·닫기' });
  const focusSearch = button('🔍', () => toggleSearch(), { class: 'icon', 'aria-label': '검색' });
  function toggleFocusIndex(open = !app.classList.contains('index-open')) {
    app.classList.toggle('index-open', open);
    if (open) { app.classList.remove('tools-open'); requestAnimationFrame(() => sidebar.reveal()); }
  }
  const focusBar = h('div', { class: 'focus-bar', role: 'toolbar', 'aria-label': '넓게 보기' }, focusFold, focusIndex, focusSearch, focusTool, ...focusPens, focusUndo, focusPrev, focusPage, focusNext, focusFit, makeLock(),
    button('✕', () => toggleFullscreen(), { class: 'icon', 'aria-label': '전체 화면 종료' }));
  function foldFocusBar(folded = !focusBar.classList.contains('folded')) {
    focusBar.classList.toggle('folded', folded);
    if (folded) app.classList.remove('tools-open');
    focusFold.textContent = folded ? '«' : '»';
    focusFold.setAttribute('aria-label', folded ? '막대 펴기' : '막대 접기');
  }
  const app = h('div', { class: 'editor' },
    h('header', { class: 'topbar' },
      h('a', { href: '#/', class: 'button' }, '← 노트북'),
      button('☰', () => toggleSidebar(), { class: 'icon', 'aria-label': '인덱스 접기/펼치기' }),
      title, status,
      button('🔍', () => toggleSearch(), { class: 'icon', 'aria-label': '검색' }),
      tagBtn, markBtn,
      button('⛶', () => toggleFullscreen(), { class: 'icon', 'aria-label': '전체 화면' }),
      button('더보기', () => moreMenu())),
    readonly ? h('div', { class: 'banner' }, '이 노트북은 다른 탭에서 열려 있어 읽기 전용입니다. 다른 탭을 닫고 새로고침하세요.') : null,
    h('div', { class: 'workspace' }, sideEl,
      h('main', { class: 'main' }, toolbar,
        h('div', { class: 'stage-wrap' }, stageEl, selbar, searchPanel, focusBar),
        h('footer', { class: 'pager' }, prevBtn, pageLabel, nextBtn, h('span', { class: 'spacer-x' }),
          button('−', () => { if (viewFree()) stage.zoomBy(0.8); }, { class: 'icon', 'aria-label': '축소' }), zoomLabel,
          button('+', () => { if (viewFree()) stage.zoomBy(1.25); }, { class: 'icon', 'aria-label': '확대' }),
          button('폭 맞춤', () => { if (viewFree()) stage.fitWidth(); }), makeLock()))));
  // 버튼을 눌러도 텍스트 입력의 포커스를 빼앗지 않는다(눌린 버튼이 다시 그려져 클릭이 사라지는 것 방지)
  app.addEventListener('mousedown', (e) => { if ((e.target as Element).closest('button')) e.preventDefault(); });
  // 넓게 보기에서 종이에 손이나 펜이 닿으면 펼쳐 둔 도구를 닫는다
  stageEl.addEventListener('pointerdown', () => app.classList.remove('tools-open', 'index-open'), true);
  root.replaceChildren(app);

  const stage = new Stage(stageEl, {
    commit: (content, defer) => {
      if (readonly) return;
      const p = page();
      history(p).push(contentOf(p));
      apply(p, content, defer);
    },
    settled: () => { quiet = false; onSave(pageSaver.state, pageSaver.lastError); refreshUi(); },
    swipe: (dir) => { if (dir === 'next' && index === pages.length - 1) void newPageAfterLast(); else go(index + (dir === 'next' ? 1 : -1)); },
    undo: () => undo(),
    follow: (link) => followLink(link),
    drawn: () => setTool('edit', 'select'), // 그린 상자를 바로 옮기거나 글을 쓸 수 있게
    selection: () => { renderToolbar(); renderSelbar(); },
    notify: (m) => toast(m),
    zoomed: (z) => (zoomLabel.textContent = `${z}%`),
    draft: (objects) => { if (!readonly) pageSaver.mark({ ...page(), objects, updatedAt: Date.now() }); },
  });
  stage.readonly = readonly;
  const sidebar = new Sidebar(sideEl, {
    open: (i) => { go(i); app.classList.remove('index-open'); if (matchMedia('(max-width: 800px)').matches) toggleSidebar(false); },
    move: (from, to) => movePage(from, to),
    add: () => void addPageDialog(),
    addOutline: () => void outlineDialog(),
    outlineMenu: (id) => outlineMenu(id),
    moveOutline: (id, target, where) => {
      if (readonly) return;
      const before = notebook.outline;
      const next = moveOutline(currentOutline(), id, target, where);
      if (!next) return;
      notebook.outline = next;
      saveOutline();
      toast('개요를 옮겼습니다.', { label: '되돌리기', run: () => {
        if (readonly) return;
        if (notebook.outline !== next) return toast('그 뒤에 개요를 다시 바꿔서 되돌릴 수 없습니다.');
        if (before) notebook.outline = before; else delete notebook.outline;
        saveOutline();
      } });
    },
    editTags: () => void tagDialog(),
    pageMenu: (i) => pageMenu(i),
  }, () => readonly);

  function apply(p: Page, content: PageContent, defer = false) {
    if (defer) { quiet = true; sidebar.pause(); }
    Object.assign(p, content, { updatedAt: Date.now() });
    pageSaver.mark(p);
    notebook.updatedAt = p.updatedAt;
    bookSaver.mark(notebook);
    // 미루는 것은 화면 갱신뿐이다. 저장은 펜을 떼는 즉시 한다
    if (defer) void flush(); else refreshUi();
  }
  function undo(redo = false) {
    if (readonly) return;
    stage.endInteraction();
    const p = page();
    const next = redo ? history(p).redo(contentOf(p)) : history(p).undo(contentOf(p));
    if (!next) return;
    apply(p, next);
    stage.refresh();
  }

  function refreshUi(reveal = false) {
    const p = page();
    pageLabel.textContent = `${index + 1} / ${pages.length}`;
    focusPage.textContent = `${index + 1}/${pages.length}`;
    focusPrev.disabled = index === 0;
    const atLast = !readonly && index === pages.length - 1;
    focusNext.disabled = readonly && index === pages.length - 1;
    focusNext.title = atLast ? '새 페이지 추가' : '뒤 쪽';
    prevBtn.disabled = index === 0;
    nextBtn.disabled = readonly && index === pages.length - 1;
    nextBtn.textContent = atLast ? '새 쪽 +' : '다음 ›';
    markBtn.textContent = p.bookmarked ? '★' : '☆';
    const pTags = p.tags ?? [];
    tagBtn.textContent = pTags.length ? `🏷 #${pTags[0]}${pTags.length > 1 ? ` +${pTags.length - 1}` : ''}` : '🏷 태그';
    tagBtn.classList.toggle('has-tag', pTags.length > 0);
    markBtn.setAttribute('aria-pressed', String(p.bookmarked));
    title.textContent = notebook.name + (p.title ? ` · ${p.title}` : '');
    sidebar.update(pages, index, reveal, currentOutline());
    renderToolbar();
  }
  function go(i: number) {
    if (i < 0 || i >= pages.length) return;
    stage.endInteraction();
    index = i;
    stage.setPage(page());
    notebook.lastPageId = page().id;
    notebook.openedAt = Date.now();
    touchBook();
    refreshUi(true);
  }
  const goId = (id: string) => { const i = pages.findIndex((p) => p.id === id); if (i >= 0) go(i); else toast('연결된 페이지를 찾을 수 없습니다.'); };

  // ---------- 도구 모음 ----------
  let mode: Mode = readonly ? 'read' : 'pen';
  let tool: Tool = 'pen';
  function setTool(m: Mode, t: Tool = m === 'edit' ? 'select' : m === 'pen' ? (['pen', 'hl', 'eraser', 'lasso'].includes(tool) ? tool : 'pen') : tool) {
    if (readonly) m = 'read';
    mode = m; tool = t;
    stage.setTool(m, t);
    renderToolbar();
  }
  function renderToolbar() {
    const b = (label: string, onclick: () => void, pressed?: boolean, attrs: Record<string, unknown> = {}) =>
      button(label, onclick, { 'aria-pressed': pressed === undefined ? undefined : String(pressed), ...attrs });
    const swatches = (colors: [string, string][], current: string, set: (c: string) => void) =>
      h('span', { class: 'group' }, ...colors.map(([c, name]) => b('', () => { set(c); renderToolbar(); }, c === current, { class: 'swatch', style: `--c:${c}`, 'aria-label': name, title: name })));
    const sizes = (list: number[], current: number, set: (n: number) => void) =>
      h('span', { class: 'group' }, ...list.map((n, i) => b('', () => { set(n); renderToolbar(); }, n === current, { class: `size s${i}`, 'aria-label': ['가늘게', '보통', '굵게'][i] })));
    // 펜 두 자루: 색과 굵기를 따로 정해 두고 번갈아 쓴다
    const penSlots = () => h('span', { class: 'group pen-slots' }, ...[0, 1].map((i) => {
      const color = i === settings.penSlot ? settings.penColor : (settings.pens?.[i]?.color ?? '#111111');
      const on = i === settings.penSlot;
      const slot = b(`펜 ${i + 1}`, () => { selectPen(i); renderToolbar(); }, on, { class: 'pen-slot', style: `--c:${color}`, title: `펜 ${i + 1} (색·굵기를 따로 저장)` });
      return slot;
    }));
    const items: (HTMLElement | null)[] = [
      h('span', { class: 'group modes' }, b('읽기', () => setTool('read'), mode === 'read'), b('필기', () => setTool('pen'), mode === 'pen', { disabled: readonly }), b('편집', () => setTool('edit'), mode === 'edit', { disabled: readonly })),
    ];
    if (mode === 'pen') {
      items.push(h('span', { class: 'group' },
        ...([['pen', '펜'], ['hl', '형광펜'], ['eraser', '지우개'], ['lasso', '올가미']] as [Tool, string][]).map(([t, l]) => b(l, () => setTool('pen', t), tool === t))));
      if (tool === 'pen') items.push(penSlots(), swatches(PEN_COLORS, settings.penColor, (c) => setPenStyle({ color: c })), sizes(PEN_SIZES, settings.penSize, (n) => setPenStyle({ size: n })));
      if (tool === 'hl') items.push(swatches(HL_COLORS, settings.hlColor, (c) => saveSettings({ hlColor: c })), sizes(HL_SIZES, settings.hlSize, (n) => saveSettings({ hlSize: n })));
      if (tool === 'pen' || tool === 'hl') items.push(b('직선', () => { saveSettings({ ruler: !settings.ruler }); renderToolbar(); }, settings.ruler));
      if (tool === 'eraser') items.push(
        h('span', { class: 'group' }, b('획 전체', () => { saveSettings({ eraserMode: 'stroke' }); renderToolbar(); }, settings.eraserMode === 'stroke'), b('부분', () => { saveSettings({ eraserMode: 'partial' }); renderToolbar(); }, settings.eraserMode === 'partial')),
        sizes(ERASER_SIZES, settings.eraserSize, (n) => saveSettings({ eraserSize: n })));
      items.push(b('펜 전용', () => { saveSettings({ penOnly: !settings.penOnly }); renderToolbar(); }, !!settings.penOnly, { class: 'pen-only', title: '켜면 손가락은 필기하지 않고 이동·확대만 합니다' }));
    } else if (mode === 'edit') {
      items.push(h('span', { class: 'group' },
        b('선택', () => setTool('edit', 'select'), tool === 'select'),
        b('T 텍스트', () => setTool('edit', 'text'), tool === 'text'),
        b('□ 상자', () => setTool('edit', 'box'), tool === 'box', { title: '끌어서 빈 상자 그리기' }),
        b('이미지', () => void insertImage()),
        b('카메라', () => void insertImage('environment')),
        b('붙여넣기', () => void pasteClipboard()),
        b('링크', () => void linkDialog())));
    }
    if (mode !== 'read') {
      const x = histories.get(page().id);
      items.push(h('span', { class: 'group' }, b('↶', () => undo(), undefined, { 'aria-label': '실행 취소', disabled: !x?.canUndo }), b('↷', () => undo(true), undefined, { 'aria-label': '다시 실행', disabled: !x?.canRedo })));
    }
    toolbar.replaceChildren(...items.filter((x): x is HTMLElement => !!x));
    const names: Partial<Record<Tool, string>> = { pen: '펜', hl: '형광펜', eraser: '지우개', lasso: '올가미', select: '선택', text: '텍스트', box: '상자' };
    focusTool.textContent = `${mode === 'read' ? '읽기' : (names[tool] ?? '도구')} ▾`;
    focusPens.forEach((fb, i) => {
      const color = i === settings.penSlot ? settings.penColor : (settings.pens?.[i]?.color ?? '#111111');
      fb.style.setProperty('--c', color);
      fb.setAttribute('aria-pressed', String(mode === 'pen' && tool === 'pen' && i === settings.penSlot));
      fb.disabled = readonly;
    });
    focusUndo.disabled = mode === 'read' || !histories.get(page().id)?.canUndo;
  }
  let selbarPos: { left: number; top: number } | null = null;
  const applySelbarPos = () => {
    if (!selbarPos) {
      selbar.classList.remove('floating');
      selbar.style.left = '';
      selbar.style.top = '';
      return;
    }
    selbar.classList.add('floating');
    selbar.style.left = `${selbarPos.left}px`;
    selbar.style.top = `${selbarPos.top}px`;
  };
  const makeSelbarDrag = () => {
    const grip = h('span', { class: 'selbar-drag', title: '끌어서 이동 (더블클릭으로 원래 위치)', 'aria-label': '도구 막대 이동' }, '⠿');
    let drag: { id: number; sx: number; sy: number; ox: number; oy: number } | null = null;
    grip.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const wrap = selbar.parentElement;
      if (!wrap) return;
      const wr = wrap.getBoundingClientRect();
      const sr = selbar.getBoundingClientRect();
      drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, ox: sr.left - wr.left, oy: sr.top - wr.top };
      try { grip.setPointerCapture(e.pointerId); } catch {}
    });
    grip.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const wrap = selbar.parentElement;
      if (!wrap) return;
      const maxX = Math.max(4, wrap.clientWidth - selbar.offsetWidth - 4);
      const maxY = Math.max(4, wrap.clientHeight - selbar.offsetHeight - 4);
      selbarPos = {
        left: Math.max(4, Math.min(maxX, Math.round(drag.ox + (e.clientX - drag.sx)))),
        top: Math.max(4, Math.min(maxY, Math.round(drag.oy + (e.clientY - drag.sy)))),
      };
      applySelbarPos();
    });
    const end = (e: PointerEvent) => { if (drag && e.pointerId === drag.id) drag = null; };
    grip.addEventListener('pointerup', end);
    grip.addEventListener('pointercancel', end);
    grip.addEventListener('dblclick', () => { selbarPos = null; applySelbarPos(); });
    return grip;
  };
  const linkName = (o: BoxObject) => {
    const i = o.pageId ? pages.findIndex((p) => p.id === o.pageId) : -1;
    return !o.pageId ? '페이지 연결' : i < 0 ? '연결 끊김' : `→ ${i + 1}쪽`;
  };
  /** 상자의 두께·테두리 색·채우기. 상자를 그리기 전에는 기본값을, 고른 상자가 있으면 그 상자까지 바꾼다 */
  function boxStyle(o?: BoxObject): HTMLElement[] {
    const now = o ?? { color: settings.boxColor, lineWidth: settings.boxWidth, fill: settings.boxFill ?? undefined };
    const set = (patch: Partial<Pick<BoxObject, 'color' | 'lineWidth' | 'fill'>>) => {
      const next = { ...now, ...patch };
      saveSettings({ boxColor: next.color, boxWidth: next.lineWidth, boxFill: next.fill ?? null });
      if (o) stage.updateSelected(patch as Partial<BoxObject>); else renderSelbar();
    };
    const [min, max] = BOX_WIDTH_RANGE;
    const thick = (d: number) => set({ lineWidth: Math.max(min, Math.min(max, Math.round((now.lineWidth + d) * 2) / 2)) });
    return [
      h('span', { class: 'group' }, h('span', { class: 'selbar-label' }, `두께 ${Math.round(now.lineWidth * 10) / 10}`),
        button('−', () => thick(-0.5), { class: 'icon', 'aria-label': '선 가늘게', disabled: now.lineWidth <= min }),
        button('+', () => thick(0.5), { class: 'icon', 'aria-label': '선 굵게', disabled: now.lineWidth >= max }),
        ...PEN_COLORS.map(([c, n]) => button('', () => set({ color: c }), { class: 'swatch', style: `--c:${c}`, 'aria-pressed': String(c === now.color), 'aria-label': `테두리 ${n}` }))),
      h('span', { class: 'group' }, h('span', { class: 'selbar-label' }, '안쪽'),
        ...([[undefined, '비움'], ['white', '흰색'], ['tint', '연한 색']] as [BoxFill | undefined, string][]).map(([v, n]) =>
          button(n, () => set({ fill: v }), { 'aria-pressed': String(v === now.fill), 'aria-label': `안쪽 ${n}` }))),
    ];
  }
  function boxTextStyle(o: BoxObject): HTMLElement[] {
    const set = (patch: Partial<BoxObject>) => stage.updateSelected(patch as Partial<PageObject>);
    const size = o.fontSize ?? 14;
    return [h('span', { class: 'group' }, h('span', { class: 'selbar-label' }, '글자'),
      button('B', () => { if (!stage.toggleSelection('**')) set({ bold: !o.bold }); }, { style: 'font-weight:700', 'aria-pressed': String(!!o.bold), 'aria-label': '굵게' }),
      button('U', () => { if (!stage.toggleSelection('__')) set({ underline: !o.underline }); }, { style: 'text-decoration:underline', 'aria-pressed': String(!!o.underline), 'aria-label': '밑줄' }),
      button('A−', () => set({ fontSize: Math.max(4, size - 2) })), button('A+', () => set({ fontSize: Math.min(96, size + 2) })),
      ...PEN_COLORS.map(([c, n]) => button('', () => set({ textColor: c }), { class: 'swatch', style: `--c:${c}`, 'aria-pressed': String(c === (o.textColor ?? '#111111')), 'aria-label': `글자 ${n}` })))];
  }
  async function boxLinkDialog(o: BoxObject) {
    if (readonly) return;
    const p = page();
    const target = pageSelect('(연결 안 함)', o.pageId);
    const ok = await modal('페이지 연결', [h('label', { class: 'field' }, '이 상자를 누르면 갈 페이지', target),
      h('p', { class: 'muted' }, '읽기 모드에서 상자를 누르면 그 페이지로 갑니다. 페이지 순서가 바뀌어도 연결은 유지됩니다.')],
      [{ label: '취소', value: '' }, { label: '확인', value: 'ok', primary: true }]).result;
    if (!ok || page() !== p) return;
    stage.selectedObject = o.id;
    stage.updateSelected({ pageId: target.value || undefined } as Partial<PageObject>);
  }
  function renderSelbar() {
    const buttons: HTMLElement[] = [];
    const o = stage.mode === 'edit' ? stage.currentObject() : undefined;
    if (stage.selectedStrokes.size) {
      buttons.push(h('span', {}, `필기 ${stage.selectedStrokes.size}개`), ...PEN_COLORS.map(([c, n]) => button('', () => stage.recolorSelection(c), { class: 'swatch', style: `--c:${c}`, 'aria-label': `${n}으로 변경` })),
        button('복제', () => stage.duplicateSelection()), button('삭제', () => stage.deleteSelection(), { class: 'danger' }));
    } else if (o) {
      if (o.type === 'text') buttons.push(button('글 편집', () => stage.editText(o)),
        button('B', () => { if (!stage.toggleSelection('**')) stage.updateSelected({ bold: !o.bold } as Partial<TextObject>); }, { style: 'font-weight:700', 'aria-pressed': String(!!o.bold), 'aria-label': '굵게', title: '굵게 (선택 영역 또는 상자 전체 · Ctrl+B)' }),
        button('U', () => { if (!stage.toggleSelection('__')) stage.updateSelected({ underline: !o.underline } as Partial<TextObject>); }, { style: 'text-decoration:underline', 'aria-pressed': String(!!o.underline), 'aria-label': '밑줄', title: '밑줄 (선택 영역 또는 상자 전체 · Ctrl+U)' }),
        button('A−', () => stage.updateSelected({ fontSize: Math.max(6, o.fontSize - 2) } as Partial<TextObject>)),
        button('A+', () => stage.updateSelected({ fontSize: Math.min(96, o.fontSize + 2) } as Partial<TextObject>)),
        ...PEN_COLORS.map(([c, n]) => button('', () => stage.updateSelected({ color: c } as Partial<TextObject>), { class: 'swatch', style: `--c:${c}`, 'aria-label': n })));
      if (o.type === 'box') buttons.push(button('글쓰기', () => stage.editBox(o)), button(linkName(o), () => void boxLinkDialog(o), { title: '읽기 모드에서 누르면 갈 페이지' }),
        ...boxStyle(o), ...(o.text ? boxTextStyle(o) : []));
      if (o.type === 'link') buttons.push(button('열기', () => followLink(o)), button('링크 수정', () => void linkDialog(o)));
      buttons.push(button(o.locked ? '잠금 해제' : '잠금', () => stage.updateSelected({ locked: !o.locked })),
        button('복제', () => stage.duplicateSelection()), button('맨 앞', () => stage.reorderSelected(true)), button('맨 뒤', () => stage.reorderSelected(false)),
        button('삭제', () => stage.deleteSelection(), { class: 'danger', disabled: o.locked }));
    }
    if (!buttons.length && stage.mode === 'edit' && stage.tool === 'box') buttons.push(...boxStyle());
    if (buttons.length) selbar.replaceChildren(makeSelbarDrag(), ...buttons);
    else selbar.replaceChildren();
    selbar.hidden = !buttons.length || readonly;
    applySelbarPos();
  }

  // ---------- 객체 삽입 ----------
  /** at: 끌어다 놓은 위치(페이지 좌표). 없으면 가운데 */
  async function placeImage(file: Blob, name: string, at?: { x: number; y: number }) {
    if (readonly) return;
    await run(async () => {
      const target = page();
      const { asset, width, height } = await prepareImage(file, name);
      await putAsset(asset);
      if (page() !== target) { toast('페이지가 바뀌어 이미지 삽입을 취소했습니다.'); return; }
      const k = Math.min((target.width * 0.6) / width, (target.height * 0.6) / height);
      setTool('edit', 'select');
      const [w, ht] = [width * k, height * k];
      const clamp = (v: number, max: number) => Math.max(0, Math.min(v, max));
      stage.addObject({ id: uid(), type: 'image', assetId: asset.id, x: at ? clamp(at.x - w / 2, target.width - w) : (target.width - w) / 2, y: at ? clamp(at.y - ht / 2, target.height - ht) : (target.height - ht) / 2, w, h: ht });
    }, '이미지를 넣지 못했습니다');
  }
  async function insertImage(capture?: string) {
    const f = await pickFile('image/*', capture);
    if (f) await placeImage(f, f.name);
  }
  function placeText(text: string) {
    if (readonly || !text.trim()) return;
    const p = page();
    setTool('edit', 'select');
    const o: TextObject = { id: uid(), type: 'text', x: p.width * 0.1, y: p.height * 0.1, w: p.width * 0.8, h: 20, text, fontSize: Math.round(p.width / 40), color: PEN_COLORS[0][0] };
    o.h = layoutText(o).height;
    stage.addObject(o);
  }
  // 파일 끌어다 놓기. 페이지 밖에 놓아도 브라우저가 파일을 열어 앱을 벗어나지 않게 막는다
  const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files');
  app.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer!.dropEffect = !readonly && stageEl.contains(e.target as Node) ? 'copy' : 'none'; } });
  app.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (readonly || !stageEl.contains(e.target as Node)) return;
    const files = [...e.dataTransfer!.files].filter((f) => f.type.startsWith('image/'));
    if (!files.length) return toast('이미지 파일만 놓을 수 있습니다. PDF는 "더보기 → PDF 가져오기"를 사용하세요.');
    const at = stage.clientToPage(e.clientX, e.clientY);
    void (async () => { for (const [i, f] of files.entries()) await placeImage(f, f.name, { x: at.x + i * 16, y: at.y + i * 16 }); })();
  });
  async function pasteClipboard() {
    if (!navigator.clipboard?.read) return toast('이 브라우저에서는 Ctrl+V(길게 눌러 붙여넣기)를 사용하거나 이미지 버튼을 이용하세요.');
    try {
      for (const item of await navigator.clipboard.read()) {
        const img = item.types.find((t) => t.startsWith('image/'));
        if (img) return placeImage(await item.getType(img), '붙여넣은 이미지');
        if (item.types.includes('text/plain')) return placeText(await (await item.getType('text/plain')).text());
      }
      toast('클립보드에 붙여넣을 이미지나 글이 없습니다.');
    } catch { toast('클립보드를 읽을 수 없습니다. 브라우저 권한을 확인하세요.'); }
  }
  const pageSelect = (none: string, current?: string) =>
    select([['', none], ...pages.map((x, i): [string, string] => [x.id, `${i + 1}. ${x.title}`])], current ?? '');
  async function linkDialog(existing?: LinkObject) {
    if (readonly) return;
    const p = page();
    const label = h('input', { type: 'text', value: existing?.label ?? '' });
    const url = h('input', { type: 'url', value: existing?.url ?? '', placeholder: 'https://…' });
    const target = pageSelect('(페이지 링크 아님)', existing?.pageId);
    const ok = await modal('링크', [h('label', { class: 'field' }, '표시할 이름', label), h('label', { class: 'field' }, '노트북 안의 페이지', target), h('label', { class: 'field' }, '또는 웹 주소', url)],
      [{ label: '취소', value: '' }, { label: '확인', value: 'ok', primary: true }]).result;
    if (!ok || page() !== p) return;
    const href = target.value ? undefined : safeUrl(url.value);
    if (!target.value && !href) return toast('연결할 페이지를 고르거나 올바른 http/https 주소를 입력하세요.');
    const name = label.value.trim() || (target.value ? target.selectedOptions[0].textContent! : href!);
    const patch = { label: name, pageId: target.value || undefined, url: href };
    setTool('edit', 'select');
    if (existing) { stage.selectedObject = existing.id; stage.updateSelected(patch as Partial<PageObject>); }
    else stage.addObject({ id: uid(), type: 'link', x: p.width * 0.1, y: p.height * 0.1, w: Math.min(p.width * 0.8, 220), h: 18 * LINE_HEIGHT + TEXT_PAD * 2, ...patch });
  }
  function followLink(l: { pageId?: string; url?: string }) {
    if (l.pageId) goId(l.pageId);
    else { const u = l.url && safeUrl(l.url); if (u) window.open(u, '_blank', 'noopener,noreferrer'); }
  }

  // ---------- 페이지 관리 ----------
  /** 구조 변경은 저장 후 하나의 트랜잭션으로 기록. 실패하면 화면 상태를 되돌린다 */
  async function structural(change: () => { put?: Page[]; remove?: string[]; at: number }) {
    if (readonly) return;
    await run(async () => {
      stage.endInteraction();
      if (!(await flush())) throw new Error('저장되지 않은 변경이 있어 페이지 작업을 중단했습니다.');
      const before = [...pages];
      const result = change();
      notebook.pageOrder = order();
      notebook.updatedAt = Date.now();
      const at = Math.max(0, Math.min(pages.length - 1, result.at));
      notebook.lastPageId = pages[at].id;
      try {
        await atomicWrite([...(result.put ?? []).map((p) => ({ store: 'pages' as const, put: p })), ...(result.remove ?? []).map((k) => ({ store: 'pages' as const, delete: k })), { store: 'notebooks', put: notebook }]);
      } catch (e) { pages.splice(0, pages.length, ...before); notebook.pageOrder = order(); throw e; }
      go(at);
    }, '페이지 작업에 실패했습니다');
  }
  const insertPage = (p: Page, after = index) => structural(() => { pages.splice(after + 1, 0, p); return { put: [p], at: after + 1 }; });
  async function addPageDialog() {
    if (readonly) return;
    const outlineName = h('input', { type: 'text', placeholder: '비워두면 개요 없이 추가', autocomplete: 'off' });
    const parentSel = outlineParentSelect();
    const fields = presetFieldsWithPreview(notebook.defaultPaper);
    const ok = await modal('새 페이지', [
      h('label', { class: 'field' }, '개요 이름 (선택)', outlineName),
      h('label', { class: 'field' }, '상위 개요', parentSel),
      ...fields.nodes,
    ], [{ label: '취소', value: '' }, { label: '추가', value: 'ok', primary: true }]).result;
    if (ok) {
      const p = newPage(notebook.id, fields.value);
      p.section = page().section;
      const t = outlineName.value.trim();
      if (t) {
        p.title = t;
        const list = ensureOutline();
        list.push({ id: uid(), title: t, pageId: p.id, ...(parentSel.value ? { parentId: parentSel.value } : {}) });
      }
      await insertPage(p);
    }
  }
  /** 마지막 쪽에서 옆으로 밀거나 › 버튼을 누르면 새 쪽을 만든다. 스와이프는 빈 쪽 뒤 실수를 막는다 */
  let creating = false;
  async function newPageAfterLast(explicit = false) {
    if (readonly || (!explicit && mode === 'read') || creating) return;
    const cur = page();
    if (!explicit && !cur.pdf && !cur.strokes.length && !cur.objects.length) return toast('마지막 쪽이 비어 있습니다. 내용을 쓴 뒤 밀면 새 쪽이 만들어집니다.');
    creating = true;
    try {
      const np = newPage(notebook.id, notebook.defaultPaper);
      if (!cur.pdf) Object.assign(np, { width: cur.width, height: cur.height, paper: { ...cur.paper } });
      np.section = cur.section;
      await insertPage(np);
      toast('새 쪽을 만들었습니다.', { label: '되돌리기', run: () => void structural(() => {
        const at = pages.indexOf(np);
        if (at < 1) return { at: index };
        pages.splice(at, 1);
        np.deletedAt = Date.now();
        return { put: [np], at: at - 1 };
      }) });
    } finally { creating = false; }
  }
  const duplicatePage = (i: number) => { const c = clonePage(pages[i], notebook.id); c.title = `${c.title} 복사본`.trim(); return insertPage(c, i); };
  function movePage(from: number, to: number) {
    const currentId = page().id;
    void structural(() => { const [p] = pages.splice(from, 1); pages.splice(to, 0, p); return { at: pages.findIndex((x) => x.id === currentId) }; });
  }
  async function deletePage(i: number) {
    if (readonly) return;
    if (pages.length === 1) return toast('마지막 남은 페이지는 삭제할 수 없습니다.');
    const p = pages[i];
    if (!(await confirmDialog('페이지 삭제', `${i + 1}쪽 "${p.title || '제목 없음'}"을(를) 삭제합니다. "더보기 → 삭제한 페이지"에서 복구할 수 있습니다.`, '삭제', true))) return;
    await structural(() => {
      const at = pages.indexOf(p);
      pages.splice(at, 1);
      p.deletedAt = Date.now();
      return { put: [p], at: index > at ? index - 1 : index };
    });
    toast('페이지를 삭제했습니다.', { label: '되돌리기', run: () => void restorePage(p, i) });
  }
  const restorePage = (p: Page, at: number) => structural(() => {
    if (pages.some((x) => x.id === p.id)) return { at: index };
    delete p.deletedAt;
    const i = Math.min(at, pages.length);
    pages.splice(i, 0, p);
    return { put: [p], at: i };
  });
  async function trashDialog() {
    const deleted = await getDeletedPages(notebook.id);
    const list = h('div', { class: 'menu-list' });
    const m = modal('삭제한 페이지', list);
    if (!deleted.length) list.append(h('p', { class: 'muted' }, '삭제한 페이지가 없습니다.'));
    for (const p of deleted) list.append(h('div', { class: 'row between' }, h('span', {}, `${p.title || '제목 없음'} · ${new Date(p.deletedAt!).toLocaleString('ko-KR')}`), h('span', { class: 'row' },
      button('복구', () => { m.close(); void restorePage(p, pages.length); }),
      button('영구 삭제', () => void (async () => {
        if (readonly || !(await confirmDialog('영구 삭제', '이 페이지는 복구할 수 없게 됩니다.', '영구 삭제', true))) return;
        m.close();
        await run(async () => { await purgePage(p); histories.delete(p.id); });
      })(), { class: 'danger' }))));
  }
  async function copyToNotebook(i: number) {
    const others = (await listNotebooks()).filter((n) => n.id !== notebook.id);
    if (!others.length) return toast('복사할 다른 노트북이 없습니다. 먼저 노트북을 만드세요.');
    const target = select(others.map((n): [string, string] => [n.id, n.name]), others[0].id);
    const ok = await modal('다른 노트북으로 복사', h('label', { class: 'field' }, '대상 노트북', target), [{ label: '취소', value: '' }, { label: '복사', value: 'ok', primary: true }]).result;
    if (!ok) return;
    await run(async () => {
      stage.endInteraction();
      await flush();
      const lockName = `tour-note:${target.value}`;
      const copy = async () => { await copyPagesTo([pages[i]], target.value); toast('복사했습니다.'); };
      if (!navigator.locks) return copy();
      await navigator.locks.request(lockName, { ifAvailable: true }, async (lock) => {
        if (!lock) throw new Error('대상 노트북이 다른 탭에서 열려 있습니다. 닫고 다시 시도하세요.');
        await copy();
      });
    });
  }
  function pageMenu(i: number) {
    menu(`${i + 1}쪽`, [
      { label: '페이지 속성 (제목·목차)', run: () => showPageProps(i) },
      { label: '복제', run: () => void duplicatePage(i) },
      i > 0 && { label: '위로 이동', run: () => movePage(i, i - 1) },
      i < pages.length - 1 && { label: '아래로 이동', run: () => movePage(i, i + 1) },
      { label: '다른 노트북으로 복사', run: () => void copyToNotebook(i) },
      { label: '이 페이지 PDF 내보내기', run: () => void exportPages([i]) },
      { label: '삭제', run: () => void deletePage(i), danger: true },
    ]);
  }
  async function showPageProps(i = index) {
    if (readonly) return;
    const p = pages[i];
    const name = h('input', { type: 'text', value: p.title });
    const sections = [...new Set(pages.map((x) => x.section).filter(Boolean))];
    const section = h('input', { type: 'text', value: p.section, list: 'sections', placeholder: '예: 1홀/A전자' });
    const end = h('input', { type: 'number', min: i + 1, max: pages.length, value: String(i + 1) });
    const ok = await modal('페이지 속성 (개요·목차)', [h('label', { class: 'field' }, '개요 제목', name), h('label', { class: 'field' }, '목차 묶음 ( / 로 하위 단계)', section),
      h('datalist', { id: 'sections' }, ...sections.map((s) => h('option', { value: s }))), h('label', { class: 'field' }, '이 목차 묶음을 몇 쪽까지 적용', end)],
      [{ label: '취소', value: '' }, { label: '저장', value: 'ok', primary: true }]).result;
    if (!ok) return;
    const last = Math.max(i, Math.min(pages.length - 1, Number(end.value) - 1 || i));
    p.title = name.value.trim();
    for (const target of pages.slice(i, last + 1)) {
      if (target !== p && target.section === section.value.trim()) continue;
      target.section = section.value.trim();
      if (target !== p) { target.updatedAt = Date.now(); pageSaver.mark(target); }
    }
    p.updatedAt = Date.now();
    pageSaver.mark(p);
    notebook.updatedAt = p.updatedAt;
    touchBook();
    refreshUi();
  }
  /** 현재 페이지의 키워드 태그를 편집한다 (개요·목차와 완전 분리) */
  async function tagDialog(i = index) {
    if (readonly) return;
    const p = pages[i];
    if (!p) return;
    const cur = new Set<string>(p.tags ?? []);
    const all = [...new Set(pages.flatMap((x) => x.tags ?? []))].sort((a, b) => a.localeCompare(b, 'ko'));
    const input = h('input', { type: 'text', placeholder: '새 태그 입력 (쉼표나 엔터로 추가)', autocomplete: 'off' });
    const currentBox = h('div', { class: 'tag-chips' });
    const poolBox = h('div', { class: 'tag-chips' });
    const norm = (s: string) => s.replace(/^#+/, '').trim().slice(0, 40);
    const addFromInput = () => {
      const parts = input.value.split(/[,\n]/).map(norm).filter(Boolean);
      if (!parts.length) return;
      for (const t of parts) { cur.add(t); if (!all.includes(t)) all.push(t); }
      input.value = '';
      redraw();
    };
    const redraw = () => {
      currentBox.replaceChildren(...(cur.size
        ? [...cur].map((t) => button(`#${t} ✕`, () => { cur.delete(t); redraw(); }, { class: 'tag-chip', 'aria-pressed': 'true' }))
        : [h('span', { class: 'muted' }, '아직 붙은 태그가 없습니다.')]));
      poolBox.replaceChildren(...all.map((t) =>
        button(`#${t}`, () => { if (cur.has(t)) cur.delete(t); else cur.add(t); redraw(); }, { class: 'tag-chip', 'aria-pressed': String(cur.has(t)) })));
    };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addFromInput(); } });
    redraw();
    const ok = await modal(`${i + 1}쪽 태그`, [
      h('div', { class: 'row' }, input, button('추가', addFromInput)),
      h('div', { class: 'field' }, '붙은 태그 (누르면 제거)', currentBox),
      ...(all.length ? [h('div', { class: 'field' }, '이 노트북의 태그 (눌러서 선택)', poolBox)] : []),
    ], [{ label: '취소', value: '' }, { label: '저장', value: 'ok', primary: true }]).result;
    if (!ok || !pages.includes(p)) return;
    addFromInput();
    const next = [...cur];
    if (next.length) p.tags = next; else delete p.tags;
    p.updatedAt = Date.now();
    pageSaver.mark(p);
    notebook.updatedAt = p.updatedAt;
    touchBook();
    refreshUi();
  }
  function toggleBookmark() {
    if (readonly) return;
    const p = page();
    p.bookmarked = !p.bookmarked;
    p.updatedAt = Date.now();
    pageSaver.mark(p);
    notebook.updatedAt = p.updatedAt;
    touchBook();
    refreshUi();
  }
  /** 기존 section/title/level 데이터를 플렉슬 스타일 계층 OutlineItem[]으로 변환 (하위 호환) */
  function deriveOutline(list: Page[]): OutlineItem[] {
    const out: OutlineItem[] = [];
    const sectionIds = new Map<string, string>();
    const lastByDepth = new Map<number, string>();
    for (const p of list) {
      const parts = p.section.split('/').map((s) => s.trim()).filter(Boolean);
      let parentId: string | undefined;
      for (let d = 0; d < parts.length; d++) {
        const key = parts.slice(0, d + 1).join('/');
        let sid = sectionIds.get(key);
        if (!sid) {
          sid = `sec-${key}`;
          sectionIds.set(key, sid);
          out.push({ id: sid, title: parts[d], pageId: p.id, ...(parentId ? { parentId } : {}) });
        }
        parentId = sid;
        lastByDepth.set(d, sid);
      }
      const t = outlineTitle(p);
      if (t) {
        const lvl = Math.max(0, Math.min(3, p.level ?? 0));
        const depth = parts.length + lvl;
        const pid = lvl > 0 ? (lastByDepth.get(depth - 1) ?? parentId) : parentId;
        const id = `pg-${p.id}`;
        out.push({ id, title: t, pageId: p.id, ...(pid ? { parentId: pid } : {}) });
        lastByDepth.set(depth, id);
      }
    }
    return out;
  }
  const currentOutline = (): OutlineItem[] => notebook.outline ?? deriveOutline(pages);
  const ensureOutline = (): OutlineItem[] => {
    if (!notebook.outline) notebook.outline = deriveOutline(pages);
    return notebook.outline;
  };
  function outlineParentSelect(excludeId?: string, selectedParentId = ''): HTMLSelectElement {
    const items = currentOutline();
    const blocked = new Set<string>();
    if (excludeId) {
      blocked.add(excludeId);
      let added = true;
      while (added) {
        added = false;
        for (const it of items) if (it.parentId && blocked.has(it.parentId) && !blocked.has(it.id)) { blocked.add(it.id); added = true; }
      }
    }
    const opts: [string, string][] = [['', '없음 (최상위)']];
    const childrenOf = new Map<string, OutlineItem[]>();
    const validIds = new Set(items.map((x) => x.id));
    for (const it of items) {
      const pid = it.parentId && validIds.has(it.parentId) ? it.parentId : '';
      const arr = childrenOf.get(pid);
      if (arr) arr.push(it); else childrenOf.set(pid, [it]);
    }
    const walk = (pid: string, depth: number) => {
      for (const it of childrenOf.get(pid) ?? []) {
        if (blocked.has(it.id)) continue;
        opts.push([it.id, `${'  '.repeat(depth)}${depth ? '↳ ' : ''}${it.title}`]);
        walk(it.id, depth + 1);
      }
    };
    walk('', 0);
    return select(opts, blocked.has(selectedParentId) ? '' : selectedParentId);
  }
  function saveOutline() {
    notebook.updatedAt = Date.now();
    touchBook();
    refreshUi();
  }
  /** 플렉슬 스타일 개요 추가 / 수정 (이름 + 상위 항목 선택) */
  async function outlineDialog(editId?: string, presetParentId?: string) {
    if (readonly) return;
    const list = currentOutline();
    const existing = editId ? list.find((x) => x.id === editId) : undefined;
    const p = existing ? (pages.find((x) => x.id === existing.pageId) ?? page()) : page();
    const pageNum = pages.indexOf(p) + 1;
    const name = h('input', { type: 'text', value: existing?.title ?? '', placeholder: '예: 센트럴홀, 소니-혼다', autocomplete: 'off' });
    const parentSel = outlineParentSelect(existing?.id, existing?.parentId ?? presetParentId ?? '');
    const choice = await modal(existing ? '개요 수정' : `개요 추가 (${pageNum}쪽)`, [
      h('label', { class: 'field' }, '개요 이름', name),
      h('label', { class: 'field' }, '상위 항목 (어디 아래에 넣을지)', parentSel),
    ], [
      { label: '취소', value: '' },
      ...(existing ? [{ label: '삭제', value: 'remove', danger: true }] : []),
      { label: '저장', value: 'ok', primary: true },
    ]).result;
    if (!choice) return;
    const items = ensureOutline();
    if (choice === 'remove' && existing) {
      const idx = items.findIndex((x) => x.id === existing.id);
      if (idx >= 0) {
        const parentOfRemoved = items[idx].parentId;
        items.splice(idx, 1);
        for (const it of items) if (it.parentId === existing.id) { if (parentOfRemoved) it.parentId = parentOfRemoved; else delete it.parentId; }
        saveOutline();
      }
      return;
    }
    const nextTitle = name.value.trim();
    if (!nextTitle) return;
    const nextParent = parentSel.value || undefined;
    if (existing) {
      const target = items.find((x) => x.id === existing.id);
      if (!target) return;
      target.title = nextTitle;
      if (nextParent) target.parentId = nextParent; else delete target.parentId;
    } else {
      items.push({ id: uid(), title: nextTitle, pageId: p.id, ...(nextParent ? { parentId: nextParent } : {}) });
    }
    saveOutline();
  }
  function moveOutlineSibling(id: string, dir: -1 | 1) {
    const items = ensureOutline();
    const cur = items.find((x) => x.id === id);
    if (!cur) return;
    const sibIdx = items.map((x, i) => ((x.parentId ?? '') === (cur.parentId ?? '') ? i : -1)).filter((i) => i >= 0);
    const pos = sibIdx.findIndex((i) => items[i].id === id);
    const swapPos = pos + dir;
    if (pos < 0 || swapPos < 0 || swapPos >= sibIdx.length) return;
    const a = sibIdx[pos], b = sibIdx[swapPos];
    [items[a], items[b]] = [items[b], items[a]];
    saveOutline();
  }
  function outlineMenu(id: string) {
    if (readonly) return;
    const item = currentOutline().find((x) => x.id === id);
    if (!item) return;
    menu(item.title, [
      { label: `이 아래에 현재 쪽(${index + 1}쪽) 추가`, run: () => void outlineDialog(undefined, id) },
      { label: '이름·상위 변경', run: () => void outlineDialog(id) },
      { label: '위로 이동', run: () => moveOutlineSibling(id, -1) },
      { label: '아래로 이동', run: () => moveOutlineSibling(id, 1) },
      { label: '삭제', run: () => {
        const items = ensureOutline();
        const idx = items.findIndex((x) => x.id === id);
        if (idx < 0) return;
        const parentOfRemoved = items[idx].parentId;
        items.splice(idx, 1);
        for (const it of items) if (it.parentId === id) { if (parentOfRemoved) it.parentId = parentOfRemoved; else delete it.parentId; }
        saveOutline();
      }, danger: true },
    ]);
  }
  /** 옛 버전이 자동으로 붙인 제목을 지우고, PDF 자체 목차에 있는 쪽만 개요로 남긴다. 직접 붙인 이름은 건드리지 않는다 */
  async function cleanOutline() {
    if (readonly) return;
    if (!(await confirmDialog('개요 정리', 'PDF를 가져올 때 자동으로 붙은 제목을 지우고, PDF에 원래 있던 목차만 개요로 남깁니다. 직접 붙인 이름과 필기는 그대로입니다.', '정리'))) return;
    await run(async () => {
      stage.endInteraction();
      const ids = [...new Set(pages.flatMap((p) => (p.pdf ? [p.pdf.assetId] : [])))];
      let changed = 0;
      for (const p of pages) {
        if (looksAutoTitled(p) && !p.pdf) { p.title = ''; p.updatedAt = Date.now(); pageSaver.mark(p); changed++; } // 옛 "표지" 이름표
      }
      for (const id of ids) {
        const asset = await getAsset(id);
        if (!asset) continue;
        const doc = await openPdf(await asset.blob.arrayBuffer());
        try {
          const outline = await outlineByPage(doc);
          for (const p of pages) {
            if (p.pdf?.assetId !== id || (p.title && !looksAutoTitled(p))) continue;
            const next = outline.get(p.pdf.pageIndex)?.title ?? '';
            if (next === p.title) continue;
            p.title = next;
            p.updatedAt = Date.now();
            pageSaver.mark(p);
            changed++;
          }
        } finally { await doc.loadingTask.destroy(); }
      }
      if (changed) { notebook.updatedAt = Date.now(); touchBook(); refreshUi(); }
      toast(changed ? `개요를 정리했습니다 (${changed}쪽)` : '정리할 자동 제목이 없습니다.');
    }, '개요를 정리하지 못했습니다');
  }
  async function gotoDialog() {
    const n = await promptDialog('페이지 이동', `페이지 번호 (1~${pages.length})`, String(index + 1));
    if (n) go(Math.max(1, Math.min(pages.length, Number(n) || index + 1)) - 1);
  }
  async function changePaper() {
    if (readonly) return;
    const p = page();
    if (p.pdf) return toast('PDF 페이지는 원본이 배경이므로 종이를 바꿀 수 없습니다. 새 페이지를 추가해 사용하세요.');
    stage.endInteraction();
    const result = await paperDialog(p, notebook.defaultPaper, pages.length);
    if (!result || page() !== p) return;
    history(p).push(contentOf(p));
    apply(p, result.content);
    stage.refresh();
    if (result.asDefault) { notebook.defaultPaper = result.preset; touchBook(); }
    if (result.allSizes) resizeOtherPages(p, result.preset);
  }
  /** 나머지 쪽의 크기·방향을 맞춘다. 무늬·색은 그대로 두고, 원본이 배경인 PDF 쪽은 건너뛴다 */
  function resizeOtherPages(current: Page, preset: PaperPreset) {
    const { size, orientation } = preset;
    notebook.defaultPaper = { ...notebook.defaultPaper, size, orientation };
    touchBook();
    const { width, height } = paperDimensions(size, orientation);
    const targets = pages.filter((q) => q !== current && !q.pdf && (Math.abs(q.width - width) > 0.5 || Math.abs(q.height - height) > 0.5));
    for (const q of targets) {
      history(q).push(contentOf(q));
      apply(q, resizeContent(contentOf(q), width, height));
    }
    const skipped = pages.filter((q) => q.pdf).length;
    toast(`다른 ${targets.length}쪽의 크기를 바꿨습니다.${skipped ? ` PDF ${skipped}쪽은 그대로입니다.` : ''} 되돌리기는 각 쪽에서 ↶를 누르세요.`);
  }
  async function defaultPaperDialog() {
    const fields = presetFieldsWithPreview(notebook.defaultPaper);
    if (await modal('노트북 기본 종이', fields.nodes, [{ label: '취소', value: '' }, { label: '저장', value: 'ok', primary: true }]).result) { notebook.defaultPaper = fields.value; touchBook(); }
  }

  // ---------- 출력·가져오기 ----------
  async function exportPages(indices: number[]) {
    stage.endInteraction();
    await run(() => exportPdfFlow(indices.map((i) => pages[i]), indices.length === 1 ? `${notebook.name}-${indices[0] + 1}쪽` : notebook.name), 'PDF를 만들지 못했습니다');
  }
  async function exportDialog() {
    const range = h('input', { type: 'text', placeholder: '예: 1-5, 9, 30', value: String(index + 1) });
    const marks = pages.flatMap((p, i) => (p.bookmarked ? [i] : []));
    const choice = await modal('PDF 내보내기', [h('label', { class: 'field' }, '선택 페이지', range)], [
      { label: '취소', value: '' }, { label: `전체 ${pages.length}쪽`, value: 'all' }, { label: '현재 페이지', value: 'one' },
      ...(marks.length ? [{ label: `북마크 ${marks.length}쪽`, value: 'marks' }] : []), { label: '선택 페이지', value: 'range', primary: true }]).result;
    if (!choice) return;
    await run(async () => exportPages(choice === 'all' ? pages.map((_, i) => i) : choice === 'one' ? [index] : choice === 'marks' ? marks : parseRange(range.value, pages.length)));
  }
  async function importHere() {
    if (readonly) return;
    await run(async () => {
      stage.endInteraction();
      if (!(await flush())) throw new Error('저장되지 않은 변경이 있습니다.');
      const result = await importPdfFlow(notebook.id, page().id);
      if (!result) return;
      Object.assign(notebook, result.notebook);
      pages.splice(0, pages.length, ...(await getPages(notebook)));
      go(Math.max(0, pages.findIndex((p) => p.id === result.firstPageId)));
    }, 'PDF를 가져오지 못했습니다');
  }
  function moreMenu() {
    stage.endInteraction();
    menu('더보기', [
      !readonly && { label: '페이지 추가', run: () => void addPageDialog() },
      !readonly && { label: '종이 변경', run: () => void changePaper() },
      { label: '현재 페이지 관리 (속성·복제·복사·삭제)', run: () => pageMenu(index) },
      !readonly && { label: '삭제한 페이지', run: () => void trashDialog() },
      !readonly && { label: '개요 정리 (PDF 목차만 남기기)', run: () => void cleanOutline() },
      !readonly && { label: '노트북 기본 종이', run: () => void defaultPaperDialog() },
      !readonly && { label: 'PDF 가져오기 (현재 페이지 뒤에)', run: () => void importHere() },
      { label: 'PDF 내보내기', run: () => void exportDialog() },
      { label: '이 노트북 백업', run: () => void run(async () => { stage.endInteraction(); if (!(await flush())) throw new Error('저장되지 않은 변경이 있습니다.'); await backupFlow([notebook.id], notebook.name); const n = await getNotebook(notebook.id); notebook.lastBackupAt = n?.lastBackupAt; }, '백업에 실패했습니다') },
      { label: '설정 (펜·손바닥·E-Ink)', run: () => void settingsDialog().then(() => { stage.syncFastPen(); stage.invalidate('bg', 'ink', 'live'); renderToolbar(); }) },
      { label: `업데이트 확인 (${APP_VERSION})`, run: () => void checkForUpdate() },
    ]);
  }

  // ---------- 검색 ----------
  const query = h('input', { type: 'search', placeholder: '제목·본문·목차·PDF 텍스트 검색', 'aria-label': '검색어' });
  const results = h('div', { class: 'search-results' });
  let searchTimer: ReturnType<typeof setTimeout>;
  const doSearch = () => {
    const hits = searchPages(pages, query.value);
    results.replaceChildren(h('p', { class: 'muted' }, query.value.trim() ? `${hits.length}쪽 일치 (손글씨는 검색되지 않습니다)` : '검색어를 입력하세요.'),
      ...hits.map((x) => button('', () => { go(x.index); if (matchMedia('(max-width: 800px)').matches) toggleSearch(false); }, { class: 'hit' })));
    results.querySelectorAll('.hit').forEach((el, i) => el.append(h('b', {}, `${hits[i].index + 1}쪽 · ${hits[i].field}`), h('span', {}, hits[i].snippet)));
  };
  query.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(doSearch, 150); });
  searchPanel.append(h('div', { class: 'row' }, query, button('닫기', () => toggleSearch(false))), results);
  function toggleSearch(open = searchPanel.hidden) {
    searchPanel.hidden = !open;
    if (open) { stage.endInteraction(); query.focus(); doSearch(); }
  }

  // ---------- 레이아웃·단축키 ----------
  let sideOpen = settings.sidebar ?? window.innerWidth >= 900; // 8인치급 화면은 접힌 상태로 시작
  const applySidebar = () => { app.classList.toggle('side-closed', !sideOpen); if (sideOpen) requestAnimationFrame(() => sidebar.reveal()); };
  function toggleSidebar(open = !sideOpen) { sideOpen = open; saveSettings({ sidebar: open }); applySidebar(); }
  function toggleFullscreen() {
    const on = !app.classList.contains('focus');
    app.classList.toggle('focus', on);
    app.classList.remove('tools-open', 'index-open');
    // iPadOS/iOS Safari와 PWA 단독 모드에서는 requestFullscreen()이 두 손가락 핀치 확대를 가로채므로 CSS 전체보기만 사용한다
    const isIos = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const isStandalone = window.matchMedia?.('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
    if (isIos || isStandalone) return;
    if (on) { void document.documentElement.requestFullscreen?.().catch(() => {}); }
    else if (document.fullscreenElement) void document.exitFullscreen();
  }
  const abort = new AbortController();
  const signal = abort.signal;
  const typing = (e: Event) => (e.target as HTMLElement).closest?.('input, textarea, select, dialog');
  document.addEventListener('keydown', (e) => {
    if (typing(e) || document.querySelector('dialog[open]')) return;
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); undo(e.shiftKey); }
    else if ((e.ctrlKey || e.metaKey) && k === 'y') { e.preventDefault(); undo(true); }
    else if ((e.ctrlKey || e.metaKey) && k === 'f') { e.preventDefault(); toggleSearch(true); }
    else if (e.key === 'ArrowRight' || e.key === 'PageDown') go(index + 1);
    else if (e.key === 'ArrowLeft' || e.key === 'PageUp') go(index - 1);
    else if (e.key === 'Delete' || e.key === 'Backspace') stage.deleteSelection();
    else if (e.key === 'Escape') toggleSearch(false);
  }, { signal });
  document.addEventListener('paste', (e) => {
    if (typing(e) || document.querySelector('dialog[open]') || readonly) return;
    const file = [...(e.clipboardData?.files ?? [])].find((f) => f.type.startsWith('image/'));
    const text = e.clipboardData?.getData('text/plain');
    if (file) { e.preventDefault(); void placeImage(file, file.name); }
    else if (text) { e.preventDefault(); placeText(text); }
  }, { signal });
  document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement) app.classList.remove('focus'); }, { signal });
  document.addEventListener('visibilitychange', () => { if (document.hidden) void flush(); }, { signal });
  window.addEventListener('pagehide', () => { stage.endInteraction(); void flush(); }, { signal });
  window.addEventListener('beforeunload', (e) => {
    stage.endInteraction();
    if (pageSaver.pending || bookSaver.pending) { void flush(); e.preventDefault(); }
  }, { signal });
  window.addEventListener('tour-note:flush', ((e: CustomEvent<Promise<boolean>[]>) => { stage.endInteraction(); e.detail.push(flush()); }) as EventListener, { signal });

  applySidebar();
  setTool(mode);
  go(index);

  // 테스트와 진단에서 사용
  Object.assign(window, { __tourNote: { stage, pages, get index() { return index; }, flush, renderPage } });

  return {
    close: async () => {
      stage.endInteraction();
      while (!(await flush())) {
        if (!(await confirmDialog('저장 실패', '변경 내용을 저장하지 못했습니다. 다시 시도할까요? 취소하면 저장되지 않은 변경을 버립니다.', '다시 시도'))) break;
      }
      abort.abort();
      stage.destroy();
      sidebar.destroy();
      document.querySelectorAll('dialog').forEach((d) => d.remove());
      if (document.fullscreenElement) void document.exitFullscreen();
      release();
    },
  };
}
