export const SCHEMA_VERSION = 1;

export type PaperTemplate = 'blank' | 'lined' | 'grid' | 'dot' | 'legal'
  | 'cornell' | 'checklist' | 'mandalart' | 'quadrant' | 'weekly' | 'monthly' | 'visit';
export type PaperColor = 'white' | 'ivory' | 'yellow';
export type PaperSize = 'a4' | 'a5' | 'move';
export type Orientation = 'portrait' | 'landscape';

export interface Paper { template: PaperTemplate; color: PaperColor }
export interface PaperPreset extends Paper { size: PaperSize; orientation: Orientation }

export interface Stroke {
  id: string;
  tool: 'pen' | 'hl';
  color: string;
  /** 페이지 단위(pt) 굵기 */
  size: number;
  /** [x, y, pressure, x, y, pressure, ...] 페이지 좌표 */
  points: number[];
  /** 실제 필압 데이터 여부. false면 속도로 흉내낸다 */
  pressure: boolean;
}

interface BaseObject { id: string; x: number; y: number; w: number; h: number; locked?: boolean }
export interface TextObject extends BaseObject { type: 'text'; text: string; fontSize: number; color: string; bold?: boolean; underline?: boolean }
export interface ImageObject extends BaseObject { type: 'image'; assetId: string }
export interface LinkObject extends BaseObject { type: 'link'; label: string; url?: string; pageId?: string }
export type BoxFill = 'white' | 'tint';
/** 상자 도형. 선은 x·y·w·h 안쪽으로 lineWidth만큼 그리고, 글은 가운데에 놓는다 */
export interface BoxObject extends BaseObject {
  type: 'box'; color: string; lineWidth: number;
  /** 없으면 비어 있다. tint는 테두리 색을 옅게 한 색 */
  fill?: BoxFill;
  text?: string; fontSize?: number; textColor?: string; bold?: boolean; underline?: boolean;
  /** 읽기 모드에서 누르면 갈 페이지(번호가 아니라 ID라서 순서가 바뀌어도 따라간다) */
  pageId?: string;
}
export type PageObject = TextObject | ImageObject | LinkObject | BoxObject;

/** 실행 취소 대상이 되는 페이지 내용 */
export interface PageContent {
  width: number;
  height: number;
  paper: Paper;
  objects: PageObject[];
  strokes: Stroke[];
}

export interface Page extends PageContent {
  id: string;
  notebookId: string;
  title: string;
  /** 목차 계층. "1홀/A" 처럼 / 로 단계를 나눈다 */
  section: string;
  bookmarked: boolean;
  /** 개요에서 들여쓰는 단계(0=기본, 1~3). 제목이 있을 때만 쓴다 */
  level?: number;
  /** 페이지 키워드 태그 (개요와 별개) */
  tags?: string[];
  pdf?: { assetId: string; pageIndex: number };
  pdfText: string;
  updatedAt: number;
  deletedAt?: number;
}

export interface OutlineItem {
  id: string;
  title: string;
  pageId: string;
  parentId?: string;
}

export interface Notebook {
  id: string;
  name: string;
  pageOrder: string[];
  lastPageId?: string;
  defaultPaper: PaperPreset;
  /** 플렉슬 스타일 계층 개요 트리 (페이지 순서와 독립적, 접기/펼치기 지원) */
  outline?: OutlineItem[];
  createdAt: number;
  updatedAt: number;
  openedAt: number;
  lastBackupAt?: number;
  deletedAt?: number;
}

export interface Asset { id: string; mime: string; name: string; size: number; blob: Blob }

export const DEFAULT_PRESET: PaperPreset = { template: 'blank', color: 'white', size: 'a4', orientation: 'portrait' };

export function uid(): string {
  // randomUUID는 보안 컨텍스트(https, localhost)에서만 제공되므로 getRandomValues를 사용한다.
  const b = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(b, (v) => v.toString(16).padStart(2, '0')).join('');
}

export function paperDimensions(size: PaperSize, orientation: Orientation): { width: number; height: number } {
  const [w, h] = size === 'a4' ? [595.28, 841.89] : size === 'move' ? [420, 746.67] : [419.53, 595.28];
  return orientation === 'portrait' ? { width: w, height: h } : { width: h, height: w };
}

export function newNotebook(name: string, preset: PaperPreset = DEFAULT_PRESET): Notebook {
  const now = Date.now();
  return { id: uid(), name, pageOrder: [], defaultPaper: { ...preset }, createdAt: now, updatedAt: now, openedAt: now };
}

export function newPage(notebookId: string, preset: PaperPreset = DEFAULT_PRESET, title = ''): Page {
  return {
    id: uid(), notebookId, title, section: '', bookmarked: false, pdfText: '', updatedAt: Date.now(),
    ...paperDimensions(preset.size, preset.orientation),
    paper: { template: preset.template, color: preset.color }, objects: [], strokes: [],
  };
}

export function contentOf(p: Page): PageContent {
  return { width: p.width, height: p.height, paper: p.paper, objects: p.objects, strokes: p.strokes };
}

/** 페이지를 복제한다. 모든 편집 객체에 새 ID를 부여하고 자산(Blob)은 공유한다. */
export function clonePage(page: Page, notebookId: string): Page {
  const copy = structuredClone(page);
  copy.id = uid();
  copy.notebookId = notebookId;
  copy.strokes.forEach((s) => (s.id = uid()));
  copy.objects.forEach((o) => (o.id = uid()));
  copy.updatedAt = Date.now();
  delete copy.deletedAt;
  return copy;
}

/** 종이 크기 변경: 내용을 비율 유지하며 새 용지 안으로 옮겨 잘림을 막는다. */
export function resizeContent(c: PageContent, width: number, height: number): PageContent {
  const k = Math.min(width / c.width, height / c.height);
  const dx = (width - c.width * k) / 2;
  const dy = (height - c.height * k) / 2;
  return {
    ...c, width, height,
    strokes: c.strokes.map((s) => ({
      ...s, size: s.size * k,
      points: s.points.map((v, i) => (i % 3 === 0 ? v * k + dx : i % 3 === 1 ? v * k + dy : v)),
    })),
    objects: c.objects.map((o) => ({
      ...o, x: o.x * k + dx, y: o.y * k + dy, w: o.w * k, h: o.h * k,
      ...(o.type === 'text' ? { fontSize: o.fontSize * k } : o.type === 'box' ? { lineWidth: o.lineWidth * k, ...(o.fontSize ? { fontSize: o.fontSize * k } : {}) } : {}),
    })),
  };
}

export function assetIdsOf(page: Page): string[] {
  const ids = page.objects.flatMap((o) => (o.type === 'image' ? [o.assetId] : []));
  if (page.pdf) ids.push(page.pdf.assetId);
  return ids;
}

/** 이전 버전/누락 필드를 가진 데이터를 현재 형식으로 보정한다. 앱 업데이트 시 데이터 보존의 단일 지점. */
export function normalizePage(raw: Partial<Page> & { id: string; notebookId: string }): Page {
  const base = newPage(raw.notebookId);
  return { ...base, ...raw, paper: { ...base.paper, ...raw.paper }, objects: raw.objects ?? [], strokes: raw.strokes ?? [] };
}
export function normalizeNotebook(raw: Partial<Notebook> & { id: string }): Notebook {
  const base = newNotebook(raw.name ?? '이름 없는 노트북');
  return { ...base, ...raw, pageOrder: raw.pageOrder ?? [], defaultPaper: { ...DEFAULT_PRESET, ...raw.defaultPaper } };
}
