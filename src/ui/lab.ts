import { contentOf, newPage } from '../core/model';
import { History } from '../core/history';
import type { Action } from '../input/arbiter';
import { button, h, toast } from './dom';
import { saveSettings, settings, type Tool } from './settings';
import { Stage } from './stage';

/** 실기기 검증 화면: 브라우저가 전달하는 포인터 정보와 중재 결과를 그대로 보여준다. 저장하지 않는다. */
export async function openLab(root: HTMLElement): Promise<{ close: () => Promise<void> }> {
  const page = newPage('lab', { template: 'grid', color: 'white', size: 'a4', orientation: 'portrait' });
  const history = new History();
  const stats = { strokes: { pen: 0, touch: 0, mouse: 0 }, rejected: {} as Record<string, number>, cancels: 0, reverts: 0 };
  const seen: Record<string, { maxWidth: number; maxHeight: number; minP: number; maxP: number; tilt: boolean; coalesced: number }> = {};
  const log: string[] = [];
  const out = h('pre', { class: 'lab-log' });
  const summary = h('pre', { class: 'lab-summary' });
  const stageEl = h('div', {});
  let dirty = false;
  const paint = () => {
    if (dirty) return;
    dirty = true;
    requestAnimationFrame(() => {
      dirty = false;
      summary.textContent = [
        `확정된 획  펜 ${stats.strokes.pen} · 터치 ${stats.strokes.touch} · 마우스 ${stats.strokes.mouse}`,
        `무시한 접촉  ${Object.entries(stats.rejected).map(([k, v]) => `${k}:${v}`).join('  ') || '없음'}`,
        `취소한 획 ${stats.cancels} · 되돌린 화면이동 ${stats.reverts}`,
        ...Object.entries(seen).map(([t, s]) => `${t}: 접촉크기 최대 ${s.maxWidth.toFixed(0)}×${s.maxHeight.toFixed(0)} · 압력 ${s.minP.toFixed(2)}~${s.maxP.toFixed(2)} · 기울기 ${s.tilt ? '감지' : '없음'} · 합쳐진 이벤트 최대 ${s.coalesced}`),
      ].join('\n');
      out.textContent = log.slice(-12).join('\n');
    });
  };
  let lastType: 'pen' | 'touch' | 'mouse' = 'mouse';
  const inspect = (e: PointerEvent, actions: Action[]) => {
    const t = e.pointerType || 'mouse';
    const s = (seen[t] ??= { maxWidth: 0, maxHeight: 0, minP: 1, maxP: 0, tilt: false, coalesced: 0 });
    s.maxWidth = Math.max(s.maxWidth, e.width); s.maxHeight = Math.max(s.maxHeight, e.height);
    if (e.type !== 'pointerup' && e.pressure) { s.minP = Math.min(s.minP, e.pressure); s.maxP = Math.max(s.maxP, e.pressure); }
    s.tilt ||= !!(e.tiltX || e.tiltY);
    s.coalesced = Math.max(s.coalesced, e.getCoalescedEvents?.().length ?? 0);
    for (const a of actions) {
      if (a.kind === 'rejected') stats.rejected[a.reason] = (stats.rejected[a.reason] ?? 0) + 1;
      if (a.kind === 'drawCancel') stats.cancels++;
      if (a.kind === 'gestureRevert') stats.reverts++;
      if (a.kind === 'drawStart') lastType = t as typeof lastType;
    }
    if (e.type !== 'pointermove') log.push(`${e.type.padEnd(13)} ${t.padEnd(5)} id=${e.pointerId} ${e.width.toFixed(0)}×${e.height.toFixed(0)} p=${e.pressure.toFixed(2)} btn=${e.buttons} → ${actions.map((a) => a.kind + ('reason' in a ? `(${a.reason})` : '')).join(',') || '-'}`);
    if (log.length > 200) log.splice(0, 100);
    paint();
  };
  const stage = new Stage(stageEl, {
    commit: (content) => {
      if (content.strokes.length > page.strokes.length) stats.strokes[lastType]++;
      history.push(contentOf(page));
      Object.assign(page, content);
      paint();
    },
    swipe: (d) => toast(`스와이프: ${d === 'next' ? '다음' : '이전'} 페이지`, undefined, 1200),
    follow: () => {}, selection: () => bar(), notify: (m) => toast(m), inspect,
  });
  const toolbar = h('div', { class: 'toolbar' });
  let tool: Tool = 'pen';
  function bar() {
    if (!stage) return;
    toolbar.replaceChildren(
      ...([['pen', '펜'], ['hl', '형광펜'], ['eraser', '지우개'], ['lasso', '올가미']] as [Tool, string][]).map(([t, l]) => button(l, () => { tool = t; stage.setTool('pen', t); bar(); }, { 'aria-pressed': String(tool === t) })),
      button('펜 전용', () => { saveSettings({ penOnly: !settings.penOnly }); bar(); }, { 'aria-pressed': String(!!settings.penOnly) }),
      button('↶', () => { const c = history.undo(contentOf(page)); if (c) { Object.assign(page, c); stage.refresh(); } }, { 'aria-label': '실행 취소' }),
      button('지우기', () => { history.push(contentOf(page)); page.strokes = []; stage.refresh(); }),
      button('맞춤', () => stage.fit()),
      button('결과 복사', () => void navigator.clipboard?.writeText(`${navigator.userAgent}\n화면 ${innerWidth}×${innerHeight} @${devicePixelRatio}\n펜 전용 ${!!settings.penOnly}, 손바닥 기준 ${settings.palmSize}\n${summary.textContent}\n${log.slice(-60).join('\n')}`).then(() => toast('복사했습니다.'), () => toast('복사할 수 없습니다. 화면을 캡처하세요.'))),
    );
  }
  root.replaceChildren(h('div', { class: 'editor lab' },
    h('header', { class: 'topbar' }, h('a', { href: '#/', class: 'button' }, '← 노트북'), h('strong', {}, '펜 테스트 (저장되지 않음)')),
    toolbar, h('div', { class: 'stage-wrap' }, stageEl), h('div', { class: 'lab-panel' }, summary, out)));
  stage.setPage(page);
  stage.setTool('pen', 'pen');
  bar(); paint();
  Object.assign(window, { __tourNote: { stage, pages: [page], index: 0 } });
  return { close: async () => stage.destroy() };
}
