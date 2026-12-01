import { paperDimensions, resizeContent, type Page, type PageContent, type PaperColor, type PaperPreset, type PaperSize, type PaperTemplate, type Orientation } from '../core/model';
import { COLOR_NAMES, TEMPLATE_NAMES } from '../render/paper';
import { renderPage } from '../render/page';
import { h, modal, select } from './dom';

const SIZES: [PaperSize, string][] = [['a4', 'A4'], ['a5', 'A5'], ['move', '리마커블 Move (9:16)']];
const ORIENT: [Orientation, string][] = [['portrait', '세로'], ['landscape', '가로']];
const entries = <T extends string>(o: Record<T, string>) => Object.entries(o) as [T, string][];

export function presetFields(preset: PaperPreset, onchange: () => void = () => {}) {
  const value = { ...preset };
  const field = <K extends keyof PaperPreset>(label: string, key: K, options: [PaperPreset[K], string][]) =>
    h('label', { class: 'field' }, label, select(options, value[key], (v) => { value[key] = v; onchange(); }));
  const nodes = [
    field<'template'>('종이', 'template', entries<PaperTemplate>(TEMPLATE_NAMES)),
    field<'color'>('색상 (리갈패드는 노란색 고정)', 'color', entries<PaperColor>(COLOR_NAMES)),
    field<'size'>('크기', 'size', SIZES),
    field<'orientation'>('방향', 'orientation', ORIENT),
  ];
  return { value, nodes };
}

export function presetOf(page: Page, fallback: PaperPreset): PaperPreset {
  const long = Math.max(page.width, page.height);
  return {
    ...page.paper,
    size: Math.abs(long - 595.28) < 1 ? 'a5' : Math.abs(long - 841.89) < 1 ? 'a4' : Math.abs(long - 746.67) < 1 ? 'move' : fallback.size,
    orientation: page.width > page.height ? 'landscape' : 'portrait',
  };
}

/** 종이 변경: 미리보기 후 적용. 크기·방향을 바꾸면 내용을 비율 유지하여 새 용지 안에 맞춘다. */
export async function paperDialog(page: Page, fallback: PaperPreset): Promise<{ content: PageContent; preset: PaperPreset; asDefault: boolean } | undefined> {
  const start = presetOf(page, fallback);
  const preview = h('div', { class: 'paper-preview' });
  const note = h('p', { class: 'muted' });
  let token = 0;
  const build = (): PageContent => {
    const { value } = fields;
    const base: PageContent = { width: page.width, height: page.height, paper: { template: value.template, color: value.color }, objects: page.objects, strokes: page.strokes };
    const resized = value.size !== start.size || value.orientation !== start.orientation;
    if (!resized) return base;
    const d = paperDimensions(value.size, value.orientation);
    return resizeContent(base, d.width, d.height);
  };
  const draw = async () => {
    const mine = ++token;
    const content = build();
    const resized = content.width !== page.width || content.height !== page.height;
    note.textContent = resized ? '크기가 바뀝니다. 기존 필기·텍스트·이미지는 비율을 유지한 채 새 용지 안에 맞춰지며 잘리지 않습니다.' : '기존 필기·텍스트·이미지는 그대로 유지됩니다.';
    const canvas = await renderPage({ ...page, ...content }, Math.min(220 / content.width, 220 / content.height));
    if (mine === token) preview.replaceChildren(canvas);
  };
  const fields = presetFields(start, () => void draw());
  const asDefault = h('input', { type: 'checkbox' });
  void draw();
  const result = await modal('종이 변경', [preview, ...fields.nodes, note, h('label', { class: 'check' }, asDefault, '이 노트북의 새 페이지 기본값으로도 사용')],
    [{ label: '취소', value: '' }, { label: '적용', value: 'ok', primary: true }]).result;
  return result === 'ok' ? { content: build(), preset: fields.value, asDefault: asDefault.checked } : undefined;
}
