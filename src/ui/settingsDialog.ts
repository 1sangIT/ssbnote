import { h, modal, select } from './dom';
import { saveSettings, settings } from './settings';

export async function settingsDialog(): Promise<void> {
  const penOnly = h('input', { type: 'checkbox' });
  penOnly.checked = !!settings.penOnly;
  const eink = h('input', { type: 'checkbox' });
  eink.checked = settings.eink;
  const fastInk = h('input', { type: 'checkbox' });
  fastInk.checked = settings.fastInk;
  const palm = select([['0', '사용 안 함'], ['40', '민감 (40px)'], ['60', '보통 (60px)'], ['90', '둔감 (90px)']], String(settings.palmSize));
  const penButton = select([['eraser', '누른 채 그으면 지우개'], ['none', '일반 펜과 같게']], settings.penButton);
  const pressure = h('input', { type: 'checkbox' });
  pressure.checked = settings.penPressure;
  const twoTap = h('input', { type: 'checkbox' });
  twoTap.checked = settings.twoFingerUndo;
  const hold = h('input', { type: 'checkbox' });
  hold.checked = settings.holdStraight;
  const ok = await modal('설정', [
    h('label', { class: 'check' }, penOnly, '펜 전용 모드 (손가락은 이동·확대만)'),
    h('label', { class: 'field' }, '펜 전용 모드의 손바닥 접촉 크기 기준', palm),
    h('label', { class: 'check' }, pressure, '필압에 따라 굵기 바꾸기 (끄면 균일한 굵기)'),
    h('label', { class: 'field' }, '펜 옆 버튼 (S펜·Surface 펜)', penButton),
    h('label', { class: 'check' }, twoTap, '두 손가락으로 톡 치면 실행 취소'),
    h('label', { class: 'check' }, hold, '선을 긋고 끝에서 잠시 멈추면 직선으로'),
    h('label', { class: 'check' }, fastInk, '빠른 필기 (쓰는 동안은 단순한 선으로 바로 표시, 손을 떼면 매끈하게)'),
    h('label', { class: 'check' }, eink, 'E-Ink 모드 (흑백 고대비, 빠른 필기: 펜이 쉬면 화면 정리)'),
    h('p', { class: 'muted' }, '웹 앱의 팜 리젝션은 브라우저가 펜과 터치를 구분해 알려줄 때만 동작합니다. 기기별 동작은 "펜 테스트"에서 확인하세요. 전자종이의 화면 갱신 속도는 웹에서 제어할 수 없습니다.'),
    h('a', { href: '#/lab', onclick: () => document.querySelector<HTMLDialogElement>('dialog')?.remove() }, '펜 테스트 열기'),
  ], [{ label: '취소', value: '' }, { label: '저장', value: 'ok', primary: true }]).result;
  if (ok) saveSettings({ penOnly: penOnly.checked, eink: eink.checked, fastInk: fastInk.checked, palmSize: Number(palm.value), penButton: penButton.value as 'eraser' | 'none', twoFingerUndo: twoTap.checked, holdStraight: hold.checked, penPressure: pressure.checked });
}
