import './style.css';
import { FONT_FAMILY } from './render/text';
import { button, h, toast } from './ui/dom';
import { openEditor } from './ui/editor';
import { openLab } from './ui/lab';
import { openLibrary } from './ui/library';
import { saveSettings } from './ui/settings';

const root = document.getElementById('app')!;

async function loadFont() {
  try {
    const face = new FontFace(FONT_FAMILY, `url(${new URL('fonts/NotoSansKR-Regular.ttf', document.baseURI).href})`, { featureSettings: '"calt" 0, "liga" 0' });
    document.fonts.add(await face.load());
  } catch { toast('글꼴을 불러오지 못해 기본 글꼴을 사용합니다.'); }
}

let current: { close: () => Promise<void> } | undefined;
let queue: Promise<void> = Promise.resolve();
function route() {
  queue = queue.then(async () => {
    await current?.close();
    current = undefined;
    const [, section, id] = location.hash.split('/');
    try {
      current = section === 'n' && id ? await openEditor(root, id) : section === 'lab' ? await openLab(root) : await openLibrary(root);
    } catch (e) {
      console.error(e);
      root.replaceChildren(h('div', { class: 'fatal' }, h('h1', {}, '화면을 열 수 없습니다'), h('p', {}, String((e as Error)?.message ?? e)),
        h('p', {}, '저장된 데이터는 삭제하지 않았습니다. 사생활 보호(시크릿) 모드에서는 저장소를 사용할 수 없을 수 있습니다.'), button('다시 시도', () => location.reload())));
    }
  });
}

async function registerServiceWorker() {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator) || !window.isSecureContext) return;
  let updating = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (updating) location.reload(); });
  const reg = await navigator.serviceWorker.register('./sw.js');
  const offer = (worker: ServiceWorker) => toast('새 버전이 준비되었습니다.', {
    label: '저장 후 업데이트',
    run: () => void (async () => {
      const pending: Promise<boolean>[] = [];
      window.dispatchEvent(new CustomEvent('tour-note:flush', { detail: pending }));
      if ((await Promise.all(pending)).some((ok) => !ok)) return toast('저장에 실패해 업데이트를 미룹니다.');
      updating = true;
      worker.postMessage('skipWaiting');
    })(),
  }, 20000);
  if (reg.waiting && navigator.serviceWorker.controller) offer(reg.waiting);
  reg.addEventListener('updatefound', () => {
    const w = reg.installing;
    w?.addEventListener('statechange', () => {
      if (w.state !== 'installed') return;
      if (navigator.serviceWorker.controller) offer(w);
      else toast('오프라인 사용 준비가 완료되었습니다.');
    });
  });
}

saveSettings({});
document.addEventListener('gesturestart', (e) => e.preventDefault());
await loadFont();
window.addEventListener('hashchange', route);
route();
registerServiceWorker().catch((e) => console.warn('서비스 워커 등록 실패', e));
