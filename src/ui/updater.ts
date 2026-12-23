import { toast } from './dom';

declare const __APP_VERSION__: string | undefined;
export const APP_VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : 'dev';

let swReg: ServiceWorkerRegistration | undefined;
let updating = false;

async function applyUpdate(worker: ServiceWorker): Promise<void> {
  const pending: Promise<boolean>[] = [];
  window.dispatchEvent(new CustomEvent('tour-note:flush', { detail: pending }));
  if ((await Promise.all(pending)).some((ok) => !ok)) {
    toast('저장에 실패해 업데이트를 미룹니다.');
    return;
  }
  updating = true;
  toast('새 버전으로 업데이트하는 중…');
  worker.postMessage('skipWaiting');
}

function offer(worker: ServiceWorker): void {
  toast('새 버전이 준비되었습니다.', {
    label: '저장 후 업데이트',
    run: () => void applyUpdate(worker),
  }, 20000);
}

export async function registerUpdater(): Promise<void> {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator) || !window.isSecureContext) return;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (updating) location.reload(); });
  const reg = await navigator.serviceWorker.register('./sw.js');
  swReg = reg;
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

/** 사용자가 직접 '업데이트' 버튼을 눌렀을 때 최신 버전을 강제 확인하고 즉시 적용한다 */
export async function checkForUpdate(): Promise<void> {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) {
    location.reload();
    return;
  }
  toast('업데이트 확인 중…', undefined, 2500);
  try {
    const reg = swReg ?? (await navigator.serviceWorker.getRegistration('./'));
    if (!reg) { location.reload(); return; }
    swReg = reg;
    await reg.update();
    if (reg.waiting) { await applyUpdate(reg.waiting); return; }
    if (reg.installing) {
      const w = reg.installing;
      w.addEventListener('statechange', () => {
        if (w.state === 'installed' && navigator.serviceWorker.controller) void applyUpdate(w);
      });
      return;
    }
    toast(`이미 최신 버전입니다. (${APP_VERSION})`);
  } catch {
    toast('업데이트 확인에 실패했습니다. 네트워크 연결을 확인하세요.');
  }
}
