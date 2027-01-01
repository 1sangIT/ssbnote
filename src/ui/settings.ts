import type { BoxFill } from '../core/model';
import { DEFAULT_ARBITER } from '../input/arbiter';

export type Tool = 'pen' | 'hl' | 'eraser' | 'lasso' | 'select' | 'text' | 'box';
export type Mode = 'read' | 'pen' | 'edit';

export interface Settings {
  /** null: 사용자가 아직 고르지 않음 → 펜이 감지되면 자동으로 켠다 */
  penOnly: boolean | null;
  palmSize: number;
  penColor: string;
  penSize: number;
  /** 펜 두 자루. 지금 쓰는 펜의 값은 penColor·penSize에도 같이 들어 있다 */
  pens: { color: string; size: number }[];
  penSlot: number;
  hlColor: string;
  hlSize: number;
  /** 상자 도형의 색과 선 두께 */
  boxColor: string;
  boxWidth: number;
  boxFill: BoxFill | null;
  eraserMode: 'stroke' | 'partial';
  eraserSize: number;
  eink: boolean;
  /** 쓰는 중에는 새로 그은 부분만 단순한 선으로 바로 덧그린다(지연 감소). 손을 떼면 매끈한 선으로 바뀐다 */
  fastInk: boolean;
  /** 비우즈에 설치한 도우미 앱으로 쓰는 선을 먼저 보여 준다 */
  nativePen: boolean;
  /** 펜 옆 버튼을 누른 채 그을 때 */
  penButton: 'eraser' | 'none';
  /** 필압에 따라 굵기를 바꾼다. 끄면 균일한 굵기 */
  penPressure: boolean;
  twoFingerUndo: boolean;
  holdStraight: boolean;
  /** 펜·형광펜을 항상 직선으로 */
  ruler: boolean;
  /** null: 화면 폭에 따라 자동 */
  sidebar: boolean | null;
}

export const PEN_COLORS: [string, string][] = [['#111111', '검정'], ['#d92d20', '빨강'], ['#1d4ed8', '파랑']];
export const HL_COLORS: [string, string][] = [['#ffd60a', '노랑'], ['#4ade80', '초록'], ['#f472b6', '분홍']];
export const PEN_SIZES = [1.6, 3.6, 5];
export const HL_SIZES = [10, 16, 24];
export const ERASER_SIZES = [6, 12, 24];

const KEY = 'tour-note-settings';
const defaults: Settings = {
  penOnly: null, palmSize: DEFAULT_ARBITER.palmSize, penColor: PEN_COLORS[0][0], penSize: PEN_SIZES[1],
  pens: [{ color: PEN_COLORS[0][0], size: PEN_SIZES[1] }, { color: PEN_COLORS[1][0], size: PEN_SIZES[1] }], penSlot: 0,
  hlColor: HL_COLORS[0][0], hlSize: HL_SIZES[1], boxColor: PEN_COLORS[1][0], boxWidth: 2.5, boxFill: null, eraserMode: 'stroke', eraserSize: ERASER_SIZES[1], eink: false, fastInk: true, nativePen: false, sidebar: null,
  penPressure: false, penButton: 'eraser', twoFingerUndo: true, holdStraight: true, ruler: false,
};

function load(): Settings {
  try { return { ...defaults, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') }; }
  catch { return { ...defaults }; }
}
export const settings = load();
export function saveSettings(patch: Partial<Settings>): void {
  Object.assign(settings, patch);
  try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch { /* 설정 저장 실패는 치명적이지 않음 */ }
  document.documentElement.classList.toggle('eink', settings.eink);
}

/** 펜 두 자루 중 하나로 바꾼다. 지금 펜의 색·굵기는 자기 칸에 보관한다 */
export function selectPen(slot: number): void {
  const pens = [0, 1].map((i) => ({ ...(settings.pens?.[i] ?? defaults.pens[i]) }));
  pens[settings.penSlot] = { color: settings.penColor, size: settings.penSize };
  const next = pens[slot] ?? pens[0];
  saveSettings({ pens, penSlot: pens[slot] ? slot : 0, penColor: next.color, penSize: next.size });
}
/** 지금 쓰는 펜의 색·굵기를 바꾼다(그 펜의 칸에도 반영) */
export function setPenStyle(patch: { color?: string; size?: number }): void {
  const color = patch.color ?? settings.penColor, size = patch.size ?? settings.penSize;
  const pens = [0, 1].map((i) => ({ ...(settings.pens?.[i] ?? defaults.pens[i]) }));
  pens[settings.penSlot] = { color, size };
  saveSettings({ pens, penColor: color, penSize: size });
}
