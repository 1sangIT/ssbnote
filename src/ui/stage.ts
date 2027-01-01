import { getAsset } from '../core/db';
import { uid, type BoxObject, type LinkObject, type Page, type PageContent, type PageObject, type Stroke, type TextObject } from '../core/model';
import { FastPen, intersect, subtract, type Box, type PenArea } from '../input/fastPen';
import { PointerArbiter, type Action, type PointerInput } from '../input/arbiter';
import { renderPdfRegion, type Region } from '../pdf/pdfjs';
import { BOX_MIN, boxFill, boxFontSize, boxFrame, boxFromDrag, boxText, fitBoxFont, hitObject } from '../render/box';
import { drawBoxObject } from '../render/page';
import { detectShapePoints, drawStroke, drawStrokes, erase, lassoSelect, linePoints, pointInPolygon, strokesBounds, translateStroke, type Pt } from '../render/ink';
import { drawPaper, ruledTextBox } from '../render/paper';
import { FONT_FAMILY, LINE_HEIGHT, TEXT_PAD, UNDERLINE_OFFSET, UNDERLINE_WIDTH, layoutStyledLines, layoutText, toggleInline, type InlineMark } from '../render/text';
import { clampView, fitView, recenter, toPage, toScreen, zoomAt, type View } from '../render/view';
import { h } from './dom';
import { saveSettings, settings, type Mode, type Tool } from './settings';

export interface StageCallbacks {
  /** 내용 변경 확정. 호출자는 실행 취소 기록과 저장을 담당한다 */
  commit: (content: PageContent, defer?: boolean) => void;
  /** 미뤄 둔 화면 정리를 할 때(E-Ink 빠른 필기) */
  settled?: () => void;
  swipe: (dir: 'next' | 'prev') => void;
  undo?: () => void;
  follow: (link: LinkObject | BoxObject) => void;
  /** 상자를 하나 그렸다 */
  drawn?: () => void;
  selection: () => void;
  notify: (message: string) => void;
  zoomed?: (percent: number) => void;
  /** 텍스트 입력 중 임시 저장(실행 취소 기록 없음) */
  draft?: (objects: PageObject[]) => void;
  inspect?: (e: PointerEvent, actions: Action[]) => void;
}

type Op =
  | { type: 'ink'; stroke: Stroke; real: boolean; straight: boolean; anchor: Pt; fast: boolean; hold?: ReturnType<typeof setTimeout> }
  | { type: 'erase'; strokes: Stroke[]; last: Pt }
  | { type: 'lasso'; path: Pt[] }
  | { type: 'moveInk'; start: Pt; dx: number; dy: number }
  | { type: 'object'; start: Pt; orig: PageObject; current: PageObject; resize: boolean; moved: boolean; wasSelected: boolean }
  | { type: 'place'; start: Pt }
  | { type: 'box'; start: Pt; box: BoxObject };

const HANDLE = 22; // 크기 조절 손잡이 판정 반경(화면 px)
const UNDERLINE_CSS = `text-decoration:underline;text-decoration-skip-ink:none;text-underline-offset:${UNDERLINE_OFFSET}em;text-decoration-thickness:${UNDERLINE_WIDTH}em`;
/** E-Ink: 펜이 이만큼 쉬면 화면을 한 번에 정리한다 */
export const SETTLE_MS = 1200;
/** 비우즈 빠른 펜: 펜이 쉬고 이만큼 지나면 미리보기를 지운다. 전자종이에 진짜 획이 나타날 시간을 준다 */
const HANDOVER_MS = 900;

export class Stage {
  mode: Mode = 'pen';
  tool: Tool = 'pen';
  readonly = false;
  readonly arbiter = new PointerArbiter();
  view: View = { scale: 1, tx: 0, ty: 0 };
  selectedObject: string | null = null;
  selectedStrokes = new Set<string>();

  private page: Page | null = null;
  private bg = h('canvas', { class: 'layer' });
  private objects = h('div', { class: 'objects' });
  private ink = h('canvas', { class: 'layer' });
  private live = h('canvas', { class: 'layer' });
  private width = 0;
  private height = 0;
  private dpr = 1;
  private fitted = true;
  /** true면 두 손가락·휠로 화면을 확대/이동하지 않는다(필기 중 실수 방지) */
  viewLocked = false;
  private op: Op | null = null;
  private opPointer = -1;
  private savedView: View | null = null;
  private frame = 0;
  /** E-Ink: 저장은 끝났지만 아직 필기 층에 옮겨 그리지 않은 획(입력 층에 남아 있다) */
  private pending: Stroke[] = [];
  private unsettled = false;
  private settleTimer: ReturnType<typeof setTimeout> | undefined;
  private dirty = { bg: false, ink: false, live: false };
  private base: { key: string; canvas: HTMLCanvasElement } | null = null;
  private detail: { key: string; canvas: HTMLCanvasElement; region: Region } | null = null;
  private pdfTimer: ReturnType<typeof setTimeout> | undefined;
  private urls = new Map<string, Promise<string>>();
  private editing: { id: string; area: HTMLTextAreaElement; original: TextObject; isNew: boolean; box?: BoxObject; timer?: ReturnType<typeof setTimeout>; drafted?: boolean } | null = null;
  private rendered: { objects: PageObject[]; editing?: string } | null = null;
  private abort = new AbortController();
  private observer: ResizeObserver;
  private fastPen = new FastPen(() => this.penArea());

  constructor(private host: HTMLElement, private cb: StageCallbacks) {
    host.classList.add('stage');
    host.replaceChildren(this.bg, this.objects, this.ink, this.live);
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(host);
    this.bind();
    this.resize();
    this.syncFastPen();
  }

  /** 설정에 맞춰 비우즈 빠른 펜을 켜거나 끈다 */
  syncFastPen(): void { if (settings.nativePen) this.fastPen.start(); else this.fastPen.stop(); }

  destroy(): void {
    this.finishText();
    this.fastPen.stop();
    this.abort.abort();
    this.observer.disconnect();
    cancelAnimationFrame(this.frame);
    clearTimeout(this.pdfTimer);
    clearTimeout(this.settleTimer);
    this.page = null;
    for (const u of this.urls.values()) void u.then(URL.revokeObjectURL).catch(() => {});
    this.urls.clear();
    for (const c of [this.bg, this.ink, this.live, this.base?.canvas, this.detail?.canvas]) if (c) c.width = c.height = 0;
    this.host.replaceChildren();
  }

  // ---------- 페이지 ----------
  setPage(page: Page): void {
    this.endInteraction();
    this.fastPen.clear();
    this.page = page;
    this.selectedObject = null;
    this.selectedStrokes.clear();
    this.base = this.detail = null;
    this.rendered = null;
    if (this.viewLocked) this.applyView(this.view); else this.fit();
    this.renderObjects();
    this.cb.selection();
  }
  /** 같은 페이지의 내용이 바뀐 경우(실행 취소, 종이 변경 등) */
  refresh(): void {
    if (!this.page) return;
    this.fastPen.clear();
    const p = this.page;
    if (this.selectedObject && !p.objects.some((o) => o.id === this.selectedObject)) this.selectedObject = null;
    for (const id of this.selectedStrokes) if (!p.strokes.some((s) => s.id === id)) this.selectedStrokes.delete(id);
    if (this.fitted) this.fit(); else this.applyView(this.view);
    this.renderObjects();
    this.invalidate('bg', 'ink', 'live');
    this.cb.selection();
  }
  setTool(mode: Mode, tool: Tool): void {
    this.endInteraction();
    this.mode = mode;
    this.tool = tool;
    if (mode !== 'edit') this.selectedObject = null;
    if (mode !== 'pen' || tool !== 'lasso') this.selectedStrokes.clear();
    this.host.dataset.mode = mode;
    this.fastPen.poke();
    this.invalidate('live');
    this.cb.selection();
  }
  /** 진행 중인 입력과 텍스트 편집을 마무리 */
  endInteraction(): void {
    this.finishText();
    if (this.op) this.finishOp();
    this.settle();
    this.arbiter.reset();
  }

  /** 미뤄 둔 화면 정리를 지금 한다 */
  settle(): void {
    clearTimeout(this.settleTimer);
    if (!this.unsettled) return;
    this.unsettled = false;
    this.pending = [];
    this.invalidate('ink', 'live');
    this.cb.settled?.();
  }
  private armSettle(): void {
    clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => this.settle(), SETTLE_MS);
  }

  private commit(patch: Partial<PageContent>): void {
    this.settle();
    const p = this.page!;
    this.cb.commit({ width: p.width, height: p.height, paper: p.paper, objects: p.objects, strokes: p.strokes, ...patch });
    this.renderObjects();
    this.invalidate('ink', 'live');
    this.cb.selection();
  }

  // ---------- 화면 변환 ----------
  private fitScale() { return fitView(this.page!.width, this.page!.height, this.width, this.height).scale; }
  fit(): void {
    if (!this.page || !this.width) return;
    this.fitted = true;
    this.applyView(fitView(this.page.width, this.page.height, this.width, this.height));
  }
  fitWidth(): void {
    if (!this.page) return;
    const scale = (this.width - 16) / this.page.width;
    this.fitted = false;
    this.applyView({ scale, tx: 8, ty: 8 });
  }
  zoomBy(factor: number, cx = this.width / 2, cy = this.height / 2): void {
    if (!this.page) return;
    const min = this.fitScale() * 0.5;
    this.fitted = false;
    this.applyView(zoomAt(this.view, factor, cx, cy, min, Math.max(8, min * 16)));
  }
  private applyView(v: View): void {
    const p = this.page;
    if (!p) return;
    const old = this.view;
    this.view = clampView(v, p.width, p.height, this.width, this.height);
    if (old.scale !== this.view.scale || old.tx !== this.view.tx || old.ty !== this.view.ty) this.fastPen.clear();
    this.objects.style.transform = `translate(${this.view.tx}px, ${this.view.ty}px) scale(${this.view.scale})`;
    this.invalidate('bg', 'ink', 'live');
    this.cb.zoomed?.(Math.round((this.view.scale / this.fitScale()) * 100));
  }
  private resize(): void {
    const w = this.host.clientWidth, ht = this.host.clientHeight;
    if (!w || !ht) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    if (w === this.width && ht === this.height && dpr === this.dpr) return;
    const [oldW, oldH] = [this.width, this.height];
    this.width = w; this.height = ht; this.dpr = dpr;
    this.fastPen.moved();
    for (const c of [this.bg, this.ink, this.live]) { c.width = Math.round(w * dpr); c.height = Math.round(ht * dpr); }
    if (this.editing) {
      // 화상 키보드가 올라와도 편집 중인 상자가 보이게 한다
      const o = this.editing.original;
      const y = toScreen(this.view, o.x, o.y).y;
      this.view = { ...this.view, ty: this.view.ty + Math.min(0, ht * 0.4 - y) };
      this.objects.style.transform = `translate(${this.view.tx}px, ${this.view.ty}px) scale(${this.view.scale})`;
      this.invalidate('bg', 'ink', 'live');
    } else if (this.fitted || !oldW) this.fit();
    else this.applyView(recenter(this.view, oldW, oldH, w, ht, 1));
    this.invalidate('bg', 'ink', 'live');
  }

  // ---------- 렌더링 ----------
  invalidate(...layers: ('bg' | 'ink' | 'live')[]): void {
    for (const l of layers) this.dirty[l] = true;
    this.frame ||= requestAnimationFrame(() => {
      this.frame = 0;
      if (!this.page || !this.width) return;
      if (this.dirty.bg) this.drawBackground();
      if (this.dirty.ink) {
        this.drawInk();
        // 필기 층에 모두 옮겨졌으므로 입력 층에 남겨 둔 획은 지운다
        if (this.pending.length) { this.pending = []; this.dirty.live = true; }
      }
      if (this.dirty.live) this.drawLive();
      this.dirty = { bg: false, ink: false, live: false };
    });
  }
  // desynchronized는 일부 기기(Viwoods)에서 투명한 층이 검게 나와 쓰지 않는다
  private ctx2d(c: HTMLCanvasElement): CanvasRenderingContext2D {
    return c.getContext('2d')!;
  }
  private context(c: HTMLCanvasElement): CanvasRenderingContext2D {
    const ctx = this.ctx2d(c);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    const { scale, tx, ty } = this.view;
    ctx.setTransform(scale * this.dpr, 0, 0, scale * this.dpr, tx * this.dpr, ty * this.dpr);
    return ctx;
  }
  private drawBackground(): void {
    const p = this.page!;
    const ctx = this.context(this.bg);
    ctx.save();
    if (!settings.eink) { ctx.shadowColor = 'rgba(0,0,0,.18)'; ctx.shadowBlur = 8 * this.dpr; }
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, p.width, p.height);
    ctx.restore();
    drawPaper(ctx, p.paper, p.width, p.height);
    if (settings.eink) { ctx.strokeStyle = '#000'; ctx.lineWidth = 1 / this.view.scale; ctx.strokeRect(0, 0, p.width, p.height); }
    if (!p.pdf) return;
    const key = `${p.id}:${p.pdf.assetId}:${p.pdf.pageIndex}`;
    if (this.base?.key === key) ctx.drawImage(this.base.canvas, 0, 0, p.width, p.height);
    if (this.detail?.key.startsWith(key + '|')) {
      const r = this.detail.region;
      ctx.drawImage(this.detail.canvas, r.x, r.y, r.w, r.h);
    }
    clearTimeout(this.pdfTimer);
    this.pdfTimer = setTimeout(() => void this.renderPdf(key), this.base?.key === key ? 140 : 0);
  }
  private async renderPdf(key: string): Promise<void> {
    const p = this.page;
    if (!p?.pdf) return;
    const stale = () => this.page !== p;
    try {
      if (this.base?.key !== key) {
        const scale = Math.min(this.fitScale() * this.dpr, 2000 / Math.max(p.width, p.height));
        const canvas = await renderPdfRegion(p.pdf.assetId, p.pdf.pageIndex, scale, { x: 0, y: 0, w: p.width, h: p.height }, stale);
        if (!canvas || stale()) return;
        this.base = { key, canvas };
        this.invalidate('bg');
        return;
      }
      // 확대한 경우 보이는 영역만 선명하게 다시 그린다(메모리 제한)
      const scale = this.view.scale * this.dpr;
      if (scale <= this.base.canvas.width / p.width * 1.05) { this.detail = null; return; }
      const a = toPage(this.view, 0, 0), b = toPage(this.view, this.width, this.height);
      const x = Math.max(0, a.x), y = Math.max(0, a.y);
      const region = { x, y, w: Math.min(p.width, b.x) - x, h: Math.min(p.height, b.y) - y };
      if (region.w <= 0 || region.h <= 0) return;
      const detailKey = `${key}|${scale.toFixed(3)}:${region.x.toFixed(1)}:${region.y.toFixed(1)}:${region.w.toFixed(1)}:${region.h.toFixed(1)}`;
      if (this.detail?.key === detailKey) return;
      const canvas = await renderPdfRegion(p.pdf.assetId, p.pdf.pageIndex, scale, region, () => stale() || this.view.scale * this.dpr !== scale);
      if (!canvas || stale()) return;
      this.detail = { key: detailKey, canvas, region };
      this.invalidate('bg');
    } catch (e) {
      console.error(e);
      if (!stale()) this.cb.notify('PDF 배경을 표시하지 못했습니다.');
    }
  }
  private visibleStrokes(): Stroke[] {
    const strokes = this.page!.strokes;
    if (this.op?.type === 'erase') return this.op.strokes;
    if (this.op?.type === 'moveInk') {
      const { dx, dy } = this.op;
      return strokes.map((s) => (this.selectedStrokes.has(s.id) ? translateStroke(s, dx, dy) : s));
    }
    return strokes;
  }
  private drawInk(): void { drawStrokes(this.context(this.ink), this.visibleStrokes()); }
  private drawLive(): void {
    const ctx = this.context(this.live);
    const px = 1 / this.view.scale;
    const op = this.op;
    for (const s of this.pending) drawStroke(ctx, s);
    if (op?.type === 'ink') drawStroke(ctx, op.stroke, true);
    if (op?.type === 'box') { if (op.box.w && op.box.h) drawBoxObject(ctx, op.box); return; }
    ctx.strokeStyle = '#1f5fbf';
    ctx.lineWidth = 1.5 * px;
    if (op?.type === 'erase') {
      ctx.beginPath(); ctx.arc(op.last.x, op.last.y, settings.eraserSize * px, 0, Math.PI * 2); ctx.strokeStyle = '#555'; ctx.stroke();
    }
    ctx.setLineDash([6 * px, 4 * px]);
    if (op?.type === 'lasso') {
      ctx.beginPath(); op.path.forEach((q, i) => (i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y))); ctx.stroke();
    }
    if (this.selectedStrokes.size) {
      const b = strokesBounds(this.visibleStrokes().filter((s) => this.selectedStrokes.has(s.id)));
      ctx.strokeRect(b.x, b.y, b.w, b.h);
    }
    const o = this.currentObject();
    if (o && this.mode === 'edit') {
      ctx.strokeRect(o.x, o.y, o.w, o.h);
      ctx.setLineDash([]);
      if (!o.locked) { ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(o.x + o.w, o.y + o.h, 8 * px, 0, Math.PI * 2); ctx.fill(); ctx.stroke(); }
    }
    ctx.setLineDash([]);
  }

  /** E-Ink 빠른 필기: 화면을 지우지 않고 from번째 점부터의 새 부분만 바로 덧그린다 */
  private drawTail(s: Stroke, real: boolean, from: number): void {
    const ctx = this.ctx2d(this.live);
    const { scale, tx, ty } = this.view;
    ctx.setTransform(scale * this.dpr, 0, 0, scale * this.dpr, tx * this.dpr, ty * this.dpr);
    ctx.strokeStyle = s.color;
    ctx.lineCap = 'round';
    const p = s.points;
    for (let i = from; i < p.length; i += 3) {
      const j = Math.max(0, i - 3);
      ctx.lineWidth = real ? s.size * (0.4 + 1.2 * p[i + 2]) : s.size;
      ctx.beginPath();
      ctx.moveTo(p[j], p[j + 1]);
      ctx.lineTo(i === j ? p[i] + 0.01 : p[i], p[i + 1]);
      ctx.stroke();
    }
  }

  // ---------- 객체(DOM) ----------
  currentObject(): PageObject | undefined {
    if (this.op?.type === 'object') return this.op.current;
    return this.page?.objects.find((o) => o.id === this.selectedObject);
  }
  private assetUrl(id: string): Promise<string> {
    let u = this.urls.get(id);
    if (!u) {
      u = getAsset(id).then((a) => { if (!a) throw new Error('missing'); return URL.createObjectURL(a.blob); });
      this.urls.set(id, u);
    }
    return u;
  }
  private styleObject(el: HTMLElement, o: PageObject): void {
    Object.assign(el.style, { left: `${o.x}px`, top: `${o.y}px`, width: `${o.w}px`, height: `${o.h}px` });
    if (o.type === 'box') {
      Object.assign(el.style, { border: `${boxFrame(o).line}px solid ${o.color}`, background: boxFill(o) ?? '' });
      el.replaceChildren();
      if (o.text && this.editing?.id !== o.id) { // 편집 중에는 입력 칸이 글을 보여 준다
        const t = boxText(o);
        Object.assign(el.style, { fontSize: `${t.fontSize}px`, color: t.color });
        el.append(...this.textLines(t));
      }
    }
    if (o.type === 'text') {
      Object.assign(el.style, { fontSize: `${o.fontSize}px`, color: o.color, fontWeight: '400', textShadow: '' });
      el.replaceChildren(...this.textLines(o));
    }
  }
  private textLines(o: TextObject): HTMLElement[] {
    return layoutStyledLines(o).lines.map((spans) =>
      h('div', {}, ...(spans.length
        ? spans.map((sp) => (sp.bold || sp.underline ? h('span', { style: (sp.bold ? 'font-weight:700;text-shadow:0.45px 0 0 currentColor;' : '') + (sp.underline ? UNDERLINE_CSS : '') }, sp.text) : sp.text))
        : ['\u00a0'])));
  }
  private renderObjects(): void {
    if (!this.page) return;
    // 객체가 바뀌지 않은 필기 커밋에서는 DOM을 유지해 이미지 깜빡임과 재배치를 피한다
    if (this.rendered?.objects === this.page.objects && this.rendered.editing === this.editing?.id) return;
    this.rendered = { objects: this.page.objects, editing: this.editing?.id };
    const nodes: HTMLElement[] = this.page.objects.map((o) => {
      const el = h('div', { class: `obj obj-${o.type}`, 'data-id': o.id });
      if (o.type === 'image') {
        const img = h('img', { alt: '', draggable: 'false' });
        this.assetUrl(o.assetId).then((u) => (img.src = u)).catch(() => el.append('이미지를 불러올 수 없습니다'));
        el.append(img);
      } else if (o.type === 'link') el.append(o.label);
      this.styleObject(el, o);
      if (this.editing?.id === o.id && o.type !== 'box') el.hidden = true;
      return el;
    });
    Object.assign(this.objects.style, { fontFamily: `${FONT_FAMILY}, sans-serif`, lineHeight: String(LINE_HEIGHT) });
    this.objects.replaceChildren(...nodes);
    if (this.editing) this.objects.append(this.editing.area);
  }

  // ---------- 텍스트 편집 ----------
  /** 상자 안에 글을 쓴다. 글자는 상자에 들어가도록 자동으로 작아진다 */
  editBox(o: BoxObject): void {
    if (!this.page) return;
    const box = { ...o, text: o.text ?? '', fontSize: o.fontSize ?? boxFontSize(o, this.page.width), textColor: o.textColor ?? '#111111' };
    this.editText({ ...boxText(box), locked: o.locked }, false, box);
  }
  private boxWith(box: BoxObject, text: string): BoxObject {
    const next = { ...box, text };
    return { ...next, fontSize: fitBoxFont(next) };
  }
  editText(o: TextObject, isNew = false, box?: BoxObject): void {
    if (this.readonly || o.locked) return;
    this.finishText();
    const area = h('textarea', { class: 'text-editor', spellcheck: 'false', 'aria-label': '텍스트 상자' });
    area.value = o.text;
    Object.assign(area.style, { left: `${o.x}px`, top: `${o.y}px`, width: `${o.w}px`, fontSize: `${o.fontSize}px`, color: o.color, fontWeight: o.bold ? '700' : '400', textShadow: o.bold ? '0.45px 0 0 currentColor' : '', textDecoration: o.underline ? 'underline' : '', padding: `${TEXT_PAD}px` });
    if (box) Object.assign(area.style, { textAlign: 'center', background: box.fill ? 'transparent' : '' });
    const grow = () => {
      if (box) {
        const t = boxText(this.boxWith(box, area.value));
        Object.assign(area.style, { fontSize: `${t.fontSize}px`, top: `${t.y}px`, height: `${t.h}px` });
        return;
      }
 area.style.height = `${Math.max(layoutText({ ...o, text: area.value }).height, area.scrollHeight)}px`; };
    area.addEventListener('input', () => {
      area.style.height = '0'; grow();
      const e = this.editing;
      if (!e) return;
      clearTimeout(e.timer);
      e.timer = setTimeout(() => {
        if (this.editing !== e || !this.page) return;
        e.drafted = true;
        if (e.box) {
          const next = area.value.trim() ? this.boxWith(e.box, area.value) : { ...e.box, text: undefined };
          this.cb.draft?.(this.page.objects.map((x) => (x.id === e.id ? next : x)));
          return;
        }
        const next: TextObject = { ...e.original, text: area.value };
        next.h = layoutText(next).height;
        const others = this.page.objects.filter((x) => x.id !== e.id);
        this.cb.draft?.(!area.value.trim() ? others : e.isNew ? [...others, next] : this.page.objects.map((x) => (x.id === e.id ? next : x)));
      }, 800);
    });
    area.setAttribute('inputmode', 'text');
    area.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') area.blur();
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') { e.preventDefault(); this.toggleSelection('**'); }
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'u') { e.preventDefault(); this.toggleSelection('__'); }
      e.stopPropagation();
    });
    area.addEventListener('blur', () => this.finishText());
    this.editing = { id: o.id, area, original: o, isNew, box };
    this.selectedObject = o.id;
    this.renderObjects();
    grow();
    area.focus({ preventScroll: true });
    this.invalidate('live');
  }
  /** 편집 중인 텍스트 상자에서 드래그 선택한 부분만 **굵게** 또는 __밑줄__ 토글. 선택 영역이 있으면 true 반환. */
  toggleSelection(mark: InlineMark): boolean {
    const a = this.editing?.area;
    if (!a || a.selectionStart === a.selectionEnd) return false;
    const r = toggleInline(a.value, a.selectionStart, a.selectionEnd, mark);
    if (!r) return true;
    a.value = r.value;
    a.focus({ preventScroll: true });
    a.setSelectionRange(r.start, r.end);
    a.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  }
  finishText(): void {
    const e = this.editing;
    if (!e || !this.page) return;
    this.editing = null;
    clearTimeout(e.timer);
    const text = e.area.value.replace(/\r\n/g, '\n');
    if (e.box) {
      // 글을 다 지워도 상자는 남긴다
      if (text !== e.original.text) {
        const next = text.trim() ? this.boxWith(e.box, text) : { ...e.box, text: undefined };
        this.commit({ objects: this.page.objects.map((o) => (o.id === e.id ? next : o)) });
      } else { if (e.drafted) this.cb.draft?.(this.page.objects); this.renderObjects(); }
      this.invalidate('live');
      return;
    }
    const next: TextObject = { ...e.original, text };
    next.h = layoutText(next).height;
    const exists = this.page.objects.some((o) => o.id === e.id);
    if (!text.trim()) {
      this.selectedObject = null;
      if (exists) this.commit({ objects: this.page.objects.filter((o) => o.id !== e.id) });
      else { this.renderObjects(); this.cb.selection(); }
    } else if (next.y + next.h > this.page.height + 1 && text !== e.original.text) {
      this.cb.notify('글이 페이지 아래를 넘었습니다. 넘친 부분은 PDF에서 잘립니다. 나눠서 새 페이지에 옮겨 주세요.');
      this.commit({ objects: exists ? this.page.objects.map((o) => (o.id === e.id ? next : o)) : [...this.page.objects, next] });
    } else if (e.isNew && !exists) this.commit({ objects: [...this.page.objects, next] });
    else if (text !== e.original.text) this.commit({ objects: this.page.objects.map((o) => (o.id === e.id ? next : o)) });
    else { if (e.drafted) this.cb.draft?.(this.page.objects); this.renderObjects(); }
    if (e.isNew && !text.trim() && e.drafted) this.cb.draft?.(this.page.objects);
    this.invalidate('live');
  }

  // ---------- 선택 동작 ----------
  private select(id: string | null): void { this.selectedObject = id; this.invalidate('live'); this.cb.selection(); }
  addObject(o: PageObject): void {
    this.selectedObject = o.id;
    this.commit({ objects: [...this.page!.objects, o] });
  }
  updateSelected(patch: Partial<PageObject>): void {
    const o = this.page?.objects.find((x) => x.id === this.selectedObject);
    if (!o) return;
    const next = { ...o, ...patch } as PageObject;
    if (next.type === 'text') next.h = layoutText(next).height;
    this.commit({ objects: this.page!.objects.map((x) => (x.id === o.id ? next : x)) });
  }
  reorderSelected(toFront: boolean): void {
    const o = this.page?.objects.find((x) => x.id === this.selectedObject);
    if (!o) return;
    const rest = this.page!.objects.filter((x) => x !== o);
    this.commit({ objects: toFront ? [...rest, o] : [o, ...rest] });
  }
  deleteSelection(): void {
    if (this.readonly || !this.page) return;
    if (this.selectedStrokes.size) {
      const strokes = this.page.strokes.filter((s) => !this.selectedStrokes.has(s.id));
      this.selectedStrokes.clear();
      this.commit({ strokes });
    } else {
      const o = this.currentObject();
      if (!o || o.locked) return;
      this.selectedObject = null;
      this.commit({ objects: this.page.objects.filter((x) => x.id !== o.id) });
    }
  }
  duplicateSelection(): void {
    if (!this.page) return;
    if (this.selectedStrokes.size) {
      const copies = this.page.strokes.filter((s) => this.selectedStrokes.has(s.id)).map((s) => ({ ...translateStroke(s, 14, 14), id: uid() }));
      this.selectedStrokes = new Set(copies.map((s) => s.id));
      this.commit({ strokes: [...this.page.strokes, ...copies] });
    } else {
      const o = this.currentObject();
      if (o) this.addObject({ ...o, id: uid(), x: o.x + 14, y: o.y + 14, locked: false });
    }
  }
  recolorSelection(color: string): void {
    this.commit({ strokes: this.page!.strokes.map((s) => (this.selectedStrokes.has(s.id) && s.tool === 'pen' ? { ...s, color } : s)) });
  }

  // ---------- 입력 ----------
  /** 화면 좌표(client)를 페이지 좌표로 */
  clientToPage(x: number, y: number): Pt {
    const r = this.host.getBoundingClientRect();
    return toPage(this.view, x - r.left, y - r.top);
  }
  private input(e: PointerEvent): PointerInput {
    const r = this.host.getBoundingClientRect();
    const type = e.pointerType === 'pen' ? 'pen' : e.pointerType === 'touch' ? 'touch' : 'mouse';
    return { id: e.pointerId, type, x: e.clientX - r.left, y: e.clientY - r.top, t: performance.now(), width: e.width, height: e.height };
  }
  private objectAt(p: Pt): PageObject | undefined {
    return hitObject(this.page!.objects, p, this.view.scale);
  }
  private onHandle(s: Pt): boolean {
    const o = this.page!.objects.find((x) => x.id === this.selectedObject);
    if (!o || o.locked) return false;
    const c = toScreen(this.view, o.x + o.w, o.y + o.h);
    return Math.hypot(s.x - c.x, s.y - c.y) <= HANDLE;
  }
  /** 비우즈 빠른 펜이 미리 그려도 되는 곳: 펜으로 쓰는 중일 때, 종이 안에서, 위에 뜬 막대·창을 뺀 곳 */
  private penArea(): PenArea | null {
    const p = this.page;
    if (!p || !this.width || document.hidden || this.readonly || this.editing || this.mode !== 'pen' || this.tool !== 'pen' || settings.ruler) return null;
    if (document.querySelector('dialog[open]')) return null;
    const box = (el: Element): Box => { const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom }; };
    const host = box(this.host), a = toScreen(this.view, 0, 0), z = toScreen(this.view, p.width, p.height);
    const paper = intersect(host, { l: host.l + a.x, t: host.t + a.y, r: host.l + z.x, b: host.t + z.y });
    let boxes = paper ? [paper] : [];
    const over = [...(this.host.parentElement?.children ?? []), ...document.querySelectorAll('.sidebar, .toolbar, .toast')];
    for (const el of over) if (el !== this.host) { const hole = box(el); boxes = boxes.flatMap((b) => subtract(b, hole)); }
    return { boxes, color: settings.penColor, width: settings.penSize * this.view.scale };
  }
  private wantsDraw(e: PointerEvent, i: PointerInput): boolean {
    if (this.readonly || this.mode === 'read') return false;
    if (i.type === 'mouse' && e.button !== 0) return false;
    if (this.mode === 'pen') return i.type === 'pen' || !this.arbiter.config.penOnly;
    if (this.tool === 'text' || this.tool === 'box') return true;
    return this.onHandle(i) || !!this.objectAt(toPage(this.view, i.x, i.y));
  }

  private bind(): void {
    const signal = this.abort.signal;
    const el = this.host;
    const on = <K extends keyof HTMLElementEventMap>(type: K, fn: (e: HTMLElementEventMap[K]) => void, passive = true) =>
      el.addEventListener(type, fn as EventListener, { signal, passive });
    const inEditor = (e: Event) => e.target instanceof HTMLTextAreaElement;

    on('pointerdown', (e) => {
      if (!this.page || inEditor(e)) return;
      e.preventDefault();
      this.finishText();
      const i = this.input(e);
      if (i.type === 'pen' && settings.penOnly === null) {
        saveSettings({ penOnly: true });
        this.cb.notify('펜이 감지되어 "펜 전용" 모드를 켰습니다. 손가락은 이동·확대만 합니다.');
        this.cb.selection();
      }
      this.arbiter.config.penOnly = !!settings.penOnly;
      this.arbiter.config.palmSize = settings.palmSize;
      // iPadOS Safari에서 touch 포인터에 setPointerCapture를 걸면 두 손가락 멀티터치 핀치가 깨질 수 있으므로 mouse/pen에만 적용한다
      if (i.type !== 'touch') { try { el.setPointerCapture(e.pointerId); } catch { /* 합성 이벤트 등에서는 불가 */ } }
      const actions = this.arbiter.down(i, this.wantsDraw(e, i));
      this.apply(actions, e, i);
      this.cb.inspect?.(e, actions);
    }, false);

    on('pointermove', (e) => {
      if (!this.page) return;
      const i = this.input(e);
      if (i.type === 'pen' && e.buttons === 0) {
        this.arbiter.hover(i);
        // 펜이 화면 가까이에 있으면 다음 획을 쓰려는 것이므로 정리를 늦춘다
        if (this.unsettled && !this.op) this.armSettle();
        return;
      }
      if (i.type === 'mouse' && e.buttons === 0) return;
      const actions = this.arbiter.move(i);
      this.apply(actions, e, i);
      this.cb.inspect?.(e, actions);
    });
    const finish = (cancel: boolean) => (e: PointerEvent) => {
      if (!this.page) return;
      const i = this.input(e);
      const actions = cancel ? this.arbiter.cancel(i) : this.arbiter.up(i);
      this.apply(actions, e, i);
      this.cb.inspect?.(e, actions);
    };
    on('pointerup', finish(false));
    on('pointercancel', finish(true));
    on('lostpointercapture', (e) => { if (e.pointerId === this.opPointer && this.op) finish(true)(e); });

    on('wheel', (e) => {
      if (!this.page || this.arbiter.penDown) return;
      e.preventDefault();
      if (this.viewLocked) return;
      const r = el.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) this.zoomBy(Math.exp(-e.deltaY * 0.004), e.clientX - r.left, e.clientY - r.top);
      else { this.fitted = false; this.applyView({ ...this.view, tx: this.view.tx - e.deltaX, ty: this.view.ty - e.deltaY }); }
    }, false);
    // iOS/iPadOS Safari: 스크롤·브라우저 자체 핀치 확대·Scribble·길게 누르기 메뉴 억제
    // 단, 텍스트 편집 상자가 방금 열렸을 때는 touchend에서 preventDefault를 막지 않고 focus()를 호출해야 가상 키보드가 올라온다
    for (const type of ['touchstart', 'touchmove'] as const) on(type, (e) => { if (!inEditor(e) && e.cancelable) e.preventDefault(); }, false);
    on('touchend', (e) => {
      if (this.editing) {
        this.editing.area.focus({ preventScroll: true });
        return;
      }
      if (!inEditor(e) && e.cancelable) e.preventDefault();
    }, false);
    on('click', () => {
      if (this.editing && document.activeElement !== this.editing.area) this.editing.area.focus({ preventScroll: true });
    });
    for (const type of ['gesturestart', 'gesturechange']) el.addEventListener(type, (e) => { if (!inEditor(e) && e.cancelable) e.preventDefault(); }, { signal, passive: false });
    on('contextmenu', (e) => { if (!inEditor(e)) e.preventDefault(); }, false);
    on('dblclick', (e) => {
      if (inEditor(e) || this.mode !== 'edit') return;
      const o = this.currentObject();
      if (o?.type === 'text') this.editText(o);
    });

    // 펜으로 쓰는 동안 화면 다른 곳(도구·썸네일)에 닿은 손바닥 무시
    const guard = (e: Event) => {
      const t = e as TouchEvent & PointerEvent;
      if (el.contains(t.target as Node)) return;
      if (t.type === 'click' ? t.pointerType === 'touch' && this.arbiter.penActive(performance.now()) : this.arbiter.penDown) {
        if (t.type === 'touchstart' && (t.changedTouches[0] as Touch & { touchType?: string }).touchType === 'stylus') return;
        if (t.cancelable) t.preventDefault();
        t.stopPropagation();
      }
    };
    for (const type of ['touchstart', 'touchmove', 'click']) document.addEventListener(type, guard, { capture: true, passive: false, signal });
    const interrupt = () => { if (this.op) this.finishOp(); this.arbiter.reset(); };
    window.addEventListener('blur', () => { if (!this.editing) interrupt(); }, { signal });
    document.addEventListener('visibilitychange', () => { if (document.hidden) this.endInteraction(); }, { signal });
  }

  private apply(actions: Action[], e: PointerEvent, i: PointerInput): void {
    for (const a of actions) {
      switch (a.kind) {
        case 'drawStart': this.opPointer = a.id; this.startOp(e, i); break;
        case 'drawMove': if (a.id === this.opPointer) this.moveOp(e); break;
        case 'drawEnd': if (a.id === this.opPointer) { if (e.type === 'pointerup' && e.pointerId === a.id) this.moveOp(e, true); this.finishOp(); } break;
        case 'drawCancel': if (a.id === this.opPointer) this.cancelOp(); break;
        case 'gestureStart': this.savedView = { ...this.view }; break;
        case 'gestureMove': {
          if (this.viewLocked) break;
          this.fitted &&= a.scale === 1;
          const moved = { ...this.view, tx: this.view.tx + a.dx, ty: this.view.ty + a.dy };
          const min = this.fitScale() * 0.5;
          if (a.scale !== 1) this.fitted = false;
          this.applyView(zoomAt(moved, a.scale, a.cx, a.cy, min, Math.max(8, min * 16)));
          break;
        }
        case 'gestureRevert': if (this.savedView) this.applyView(this.savedView); break;
        case 'gestureEnd': {
          const p = this.page!;
          const narrow = p.width * this.view.scale <= this.width + 1;
          if (a.twoTap && settings.twoFingerUndo && this.mode !== 'read' && !this.readonly) {
            if (this.savedView) this.applyView(this.savedView);
            this.cb.undo?.();
          } else if (a.swipe && narrow && (i.type === 'touch' || this.mode === 'read')) this.cb.swipe(a.swipe);
          else if (a.tap) this.tap(toPage(this.view, a.x, a.y));
          else if (this.view.scale < this.fitScale()) this.fit();
          break;
        }
      }
    }
  }
  private tap(p: Pt): void {
    if (this.mode === 'read') {
      // 연결된 것만 찾는다. 연결 없는 상자가 위에 겹쳐 있어도 아래 링크를 누를 수 있다
      const o = hitObject(this.page!.objects.filter((x) => x.type === 'link' || (x.type === 'box' && x.pageId)), p, this.view.scale);
      if (o?.type === 'link' || o?.type === 'box') this.cb.follow(o);
    }
    else if (this.mode === 'edit' && this.selectedObject) this.select(null);
  }

  private pagePoint(e: PointerEvent): Pt {
    const r = this.host.getBoundingClientRect();
    return toPage(this.view, e.clientX - r.left, e.clientY - r.top);
  }
  private startOp(e: PointerEvent, i: PointerInput): void {
    clearTimeout(this.settleTimer);
    const p = this.pagePoint(e);
    const page = this.page!;
    if (this.mode === 'edit') {
      if (this.onHandle(i)) {
        const o = page.objects.find((x) => x.id === this.selectedObject)!;
        this.op = { type: 'object', start: p, orig: o, current: o, resize: true, moved: false, wasSelected: true };
      } else if (this.tool === 'box') {
        // 글 위에서 시작해도 상자를 그린다. 끌지 않고 누르기만 하면 그 객체를 고른다(finishOp)
        this.op = { type: 'box', start: p, box: { id: uid(), type: 'box', x: p.x, y: p.y, w: 0, h: 0, color: settings.boxColor, lineWidth: settings.boxWidth, ...(settings.boxFill ? { fill: settings.boxFill } : {}) } };
      } else {
        const o = this.objectAt(p);
        if (o) {
          this.op = { type: 'object', start: p, orig: o, current: o, resize: false, moved: false, wasSelected: this.selectedObject === o.id };
          this.select(o.id);
        } else this.op = { type: 'place', start: p };
      }
    } else {
      // 펜 뒤쪽 지우개, 또는 설정에 따라 옆 버튼(2)
      const eraserEnd = !!(e.buttons & 32) || e.button === 5;
      const sideButton = settings.penButton === 'eraser' && (!!(e.buttons & 2) || e.button === 2);
      const tool: Tool = e.pointerType === 'pen' && (eraserEnd || sideButton) ? 'eraser' : this.tool;
      if (tool === 'eraser') {
        this.fastPen.clear();
        this.selectedStrokes.clear();
        this.op = { type: 'erase', strokes: page.strokes, last: p };
        this.eraseTo(p);
      } else if (tool === 'lasso') {
        const sel = page.strokes.filter((s) => this.selectedStrokes.has(s.id));
        const b = sel.length ? strokesBounds(sel) : null;
        if (b && pointInPolygon(p.x, p.y, [{ x: b.x, y: b.y }, { x: b.x + b.w, y: b.y }, { x: b.x + b.w, y: b.y + b.h }, { x: b.x, y: b.y + b.h }]))
          this.op = { type: 'moveInk', start: p, dx: 0, dy: 0 };
        else { this.selectedStrokes.clear(); this.op = { type: 'lasso', path: [p] }; this.cb.selection(); this.invalidate('ink'); }
      } else {
        const hl = tool === 'hl';
        // 필압을 끄면 압력을 0.5로 고정해 균일한 굵기로 그린다(pressure: true = 속도 흉내도 끔)
        const real = e.pointerType === 'pen' && settings.penPressure;
        const uniform = !settings.penPressure;
        this.op = { type: 'ink', real, straight: settings.ruler, anchor: p, fast: (settings.eink || settings.fastInk) && !hl && !settings.ruler, stroke: { id: uid(), tool: hl ? 'hl' : 'pen', color: hl ? settings.hlColor : settings.penColor, size: hl ? settings.hlSize : settings.penSize, pressure: real || uniform, points: [p.x, p.y, real ? e.pressure || 0.5 : 0.5] } };
        this.armHold();
        if (e.pointerType === 'pen' && !hl && !settings.ruler) this.fastPen.penDown(e.clientX, e.clientY);
        const op = this.op as Extract<Op, { type: 'ink' }>;
        if (op.fast) { this.drawTail(op.stroke, op.real, 0); return; }
      }
    }
    this.invalidate('live');
  }
  /** 끝에서 잠시 멈추면 직선·원/타원·사각형·삼각형으로 자동 보정한다 */
  private armHold(): void {
    const op = this.op;
    if (op?.type !== 'ink') return;
    clearTimeout(op.hold);
    if (!settings.holdStraight || op.straight) return;
    op.hold = setTimeout(() => {
      const pts = op.stroke.points;
      if (this.op !== op) return;
      const snapped = detectShapePoints(pts, 40 / this.view.scale);
      if (!snapped) return;
      op.straight = true;
      op.stroke.points = snapped;
      op.stroke.pressure = true;
      this.invalidate('live');
    }, 600);
  }
  private eraseTo(p: Pt): void {
    const op = this.op as Extract<Op, { type: 'erase' }>;
    const next = erase(op.strokes, op.last, p, settings.eraserSize / this.view.scale, settings.eraserMode, uid);
    op.last = p;
    if (next !== op.strokes) { op.strokes = next; this.invalidate('ink'); }
  }
  private moveOp(e: PointerEvent, final = false): void {
    const op = this.op;
    if (!op) return;
    const events = !final && e.getCoalescedEvents?.().length ? e.getCoalescedEvents() : [e];
    const p = this.pagePoint(e);
    if (op.type === 'ink') {
      if (op.straight) {
        const pts = op.stroke.points;
        op.stroke.points = linePoints(pts[0], pts[1], p.x, p.y);
        op.stroke.pressure = true;
        this.invalidate('live');
        return;
      }
      if (!final && Math.hypot(p.x - op.anchor.x, p.y - op.anchor.y) * this.view.scale > 5) { op.anchor = p; this.armHold(); }
      const pts = op.stroke.points;
      const drawn = pts.length;
      for (const c of events) {
        const q = this.pagePoint(c);
        const n = pts.length;
        if (Math.hypot(q.x - pts[n - 3], q.y - pts[n - 2]) * this.view.scale < 0.4) continue;
        // pointerup의 압력은 0이므로 직전 값을 사용
        pts.push(q.x, q.y, op.real ? (final ? pts[n - 1] : c.pressure || pts[n - 1]) : 0.5);
      }
      if (op.fast) { this.drawTail(op.stroke, op.real, drawn); return; }
    } else if (op.type === 'erase') {
      for (const c of events) this.eraseTo(this.pagePoint(c));
    } else if (op.type === 'lasso') {
      op.path.push(p);
    } else if (op.type === 'box') {
      Object.assign(op.box, boxFromDrag(op.start, p, this.page!.width, this.page!.height));
    } else if (op.type === 'moveInk') {
      op.dx = p.x - op.start.x; op.dy = p.y - op.start.y;
      this.invalidate('ink');
    } else if (op.type === 'object') {
      const dx = p.x - op.start.x, dy = p.y - op.start.y;
      if (!op.moved && Math.hypot(dx, dy) * this.view.scale < 6) return;
      if (op.orig.locked) return;
      op.moved = true;
      const o = op.orig;
      let next: PageObject;
      if (!op.resize) next = { ...o, x: o.x + dx, y: o.y + dy };
      else if (o.type === 'image') {
        const k = Math.max(24 / o.w, (o.w + dx) / o.w, 0.02);
        next = { ...o, w: o.w * k, h: o.h * k };
      } else if (o.type === 'text') {
        next = { ...o, w: Math.max(o.fontSize * 2, o.w + dx) };
        next.h = layoutText(next).height;
      } else if (o.type === 'box') next = { ...o, w: Math.max(BOX_MIN, o.w + dx), h: Math.max(BOX_MIN, o.h + dy) };
      else next = { ...o, w: Math.max(40, o.w + dx), h: Math.max(20, o.h + dy) };
      op.current = next;
      const node = this.objects.querySelector<HTMLElement>(`[data-id="${o.id}"]`);
      if (node) this.styleObject(node, next);
    }
    this.invalidate('live');
  }
  private finishOp(): void {
    const op = this.op;
    if (!op || !this.page) return;
    this.op = null;
    this.opPointer = -1;
    if (op.type === 'ink') {
      clearTimeout(op.hold);
      this.fastPen.penUp(settings.eink ? SETTLE_MS + HANDOVER_MS : HANDOVER_MS);
      const strokes = [...this.page.strokes, op.stroke];
      if (settings.eink) {
        // 저장은 지금 하고, 화면 정리만 펜이 쉴 때까지 미룬다
        this.pending.push(op.stroke);
        this.unsettled = true;
        const p = this.page;
        this.cb.commit({ width: p.width, height: p.height, paper: p.paper, objects: p.objects, strokes }, true);
        this.armSettle();
        return;
      }
      this.commit({ strokes });
    } else if (op.type === 'erase') {
      if (op.strokes !== this.page.strokes) this.commit({ strokes: op.strokes });
    } else if (op.type === 'lasso') {
      this.selectedStrokes = new Set(lassoSelect(this.page.strokes, op.path).map((s) => s.id));
      this.cb.selection();
    } else if (op.type === 'moveInk') {
      if (op.dx || op.dy) this.commit({ strokes: this.page.strokes.map((s) => (this.selectedStrokes.has(s.id) ? translateStroke(s, op.dx, op.dy) : s)) });
    } else if (op.type === 'object') {
      if (op.moved) this.commit({ objects: this.page.objects.map((o) => (o.id === op.orig.id ? op.current : o)) });
      else if (op.wasSelected && !op.resize && op.orig.type === 'text') this.editText(op.orig);
      else if (op.wasSelected && !op.resize && op.orig.type === 'box') this.editBox(op.orig);
    } else if (op.type === 'box') {
      if (op.box.w >= BOX_MIN && op.box.h >= BOX_MIN) { this.addObject(op.box); this.cb.drawn?.(); }
      else this.select(this.objectAt(op.start)?.id ?? null);
    } else if (op.type === 'place') {
      if (this.tool === 'text') {
        const p = this.page;
        // 줄 종이는 괘선에 맞추고, 그 밖에는 누른 곳부터 오른쪽 여백까지의 긴 글 상자
        const ruled = p.pdf ? undefined : ruledTextBox(p.paper, p.width, p.height, op.start.x, op.start.y, LINE_HEIGHT, TEXT_PAD);
        const fontSize = ruled?.fontSize ?? Math.round(p.width / 40);
        const x = ruled?.x ?? Math.max(0, Math.min(op.start.x, p.width - fontSize * 8));
        const o: TextObject = { id: uid(), type: 'text', x, y: ruled?.y ?? op.start.y - fontSize / 2, w: ruled?.w ?? p.width - x - 16, h: fontSize * LINE_HEIGHT + TEXT_PAD * 2, text: '', fontSize, color: settings.penColor };
        this.editText(o, true);
      }
    }
    this.invalidate('ink', 'live');
    if (this.unsettled) this.armSettle();
  }
  private cancelOp(): void {
    const op = this.op;
    this.op = null;
    this.opPointer = -1;
    if (op?.type === 'ink') { clearTimeout(op.hold); this.fastPen.penUp(0); }
    if (op?.type === 'object') { this.rendered = null; this.renderObjects(); }
    this.invalidate('ink', 'live');
    if (this.unsettled) this.armSettle();
  }
}
