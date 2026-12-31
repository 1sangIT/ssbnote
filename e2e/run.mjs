// 설치된 Edge에서 빌드 결과를 검증한다. 펜/터치는 DevTools 프로토콜로 발생시켜 실제 브라우저 PointerEvent 경로를 탄다.
// 실행: npm run build && npm run test:e2e   (실제 자료 검증: 환경변수 REAL_PDF=<경로>)
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { createFakeDrive } from '../tests/fake-drive.mjs';

const PORT = 4179;
const URL_ = `http://localhost:${PORT}/`;
const OUT = 'test-output';
mkdirSync(OUT, { recursive: true });
// 기기 화면 조건: VIEW=1536x912 DPR=1.25
const [VW, VH] = (process.env.VIEW || '1024x768').split('x').map(Number);
const DPR = Number(process.env.DPR || 1);
const results = [];
const metrics = {};
const errors = [];

const server = spawn(process.execPath, ['scripts/serve.mjs', String(PORT)], { stdio: 'ignore' });
for (let i = 0; ; i++) { try { await fetch(URL_); break; } catch { if (i > 60) throw new Error('server'); await new Promise((r) => setTimeout(r, 200)); } }

const profiles = [];
async function launch(dir) {
  if (!dir) { dir = mkdtempSync(join(tmpdir(), 'tn-')); profiles.push(dir); }
  const ctx = await chromium.launchPersistentContext(dir, { channel: 'msedge', headless: true, hasTouch: true, viewport: { width: VW, height: VH }, deviceScaleFactor: DPR, acceptDownloads: true });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.setDefaultTimeout(20000);
  const cdp = await ctx.newCDPSession(page);
  return { ctx, page, cdp, dir };
}
let B = await launch();
let { page } = B;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function check(name, fn) {
  const t = Date.now();
  try { await fn(); results.push({ name, ok: true, ms: Date.now() - t }); console.log('✓', name); }
  catch (e) {
    results.push({ name, ok: false, error: String(e.message).split('\n').slice(0, 6).join(' | ') });
    console.log('✗', name, '\n   ', e.message.split('\n').slice(0, 6).join('\n    '));
    await page.screenshot({ path: `${OUT}/fail-${results.length}.png` }).catch(() => {});
    await page.evaluate(() => document.querySelectorAll('dialog').forEach((d) => d.remove())).catch(() => {});
  }
}
const btn = (name, scope = page) => scope.getByRole('button', { name, exact: true });
const dialog = () => page.locator('dialog[open]').last();
const state = () => page.evaluate(() => {
  const t = window.__tourNote; const p = t.pages[t.index];
  return { index: t.index, count: t.pages.length, view: { ...t.stage.view }, id: p.id, title: p.title, width: p.width, height: p.height, paper: p.paper, strokes: structuredClone(p.strokes), objects: structuredClone(p.objects), selected: [...t.stage.selectedStrokes] };
});
const saved = () => page.waitForFunction(() => document.querySelector('.save-status')?.textContent === '저장됨');
const box = () => page.locator('.stage').boundingBox();
/** 페이지 좌표 → 화면 좌표 */
async function at(x, y) { const b = await box(); const { view } = await state(); return { x: b.x + view.tx + x * view.scale, y: b.y + view.ty + y * view.scale }; }
const pen = (type, p, extra = {}) => B.cdp.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: type === 'mouseMoved' && !extra.buttons ? 'none' : 'left', pointerType: 'pen', clickCount: 1, force: 0.5, ...extra });
async function penStroke(points, { steps = 8 } = {}) {
  await pen('mousePressed', points[0], { buttons: 1 });
  for (let i = 1; i < points.length; i++) for (let k = 1; k <= steps; k++) {
    const a = points[i - 1], b = points[i];
    await pen('mouseMoved', { x: a.x + ((b.x - a.x) * k) / steps, y: a.y + ((b.y - a.y) * k) / steps }, { buttons: 1, force: 0.3 + 0.4 * (k / steps) });
  }
  await pen('mouseReleased', points.at(-1), { buttons: 0 });
}
const touch = (type, points) => B.cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map((p) => ({ x: p.x, y: p.y, id: p.id ?? 0, radiusX: p.r ?? 5, radiusY: p.r ?? 5 })) });
async function swipe(a, b, r) {
  await touch('touchStart', [{ ...a, r }]);
  for (let k = 1; k <= 6; k++) await touch('touchMove', [{ x: a.x + ((b.x - a.x) * k) / 6, y: a.y + ((b.y - a.y) * k) / 6, r }]);
  await touch('touchEnd', []);
}
const settle = () => sleep(700); // 펜 직후 터치 무시 시간
const pixel = (p) => page.evaluate(({ x, y }) => {
  const c = document.querySelectorAll('.stage canvas')[1]; const r = c.getBoundingClientRect(); const k = c.width / r.width;
  const d = c.getContext('2d').getImageData(Math.round((x - r.left) * k) - 2, Math.round((y - r.top) * k) - 2, 5, 5).data;
  for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 100) return [d[i], d[i + 1], d[i + 2]];
  return null;
}, p);

async function newNotebook(name, { cover = false } = {}) {
  await page.goto(URL_ + '#/');
  await btn('+ 새 노트북').click();
  await dialog().locator('input[type=text]').fill(name);
  await dialog().getByLabel('첫 쪽에 이름을 큰 글씨로 넣기').setChecked(cover);
  await btn('만들기', dialog()).click();
  await page.waitForFunction(() => location.hash.startsWith('#/n/') && window.__tourNote?.pages.length);
  await page.locator('.stage').waitFor();
  await sleep(200);
}
async function openNotebook(name) {
  await page.goto(URL_ + '#/');
  await page.locator('.nb-open', { hasText: name }).first().click();
  await page.locator('.stage').waitFor();
  await sleep(400);
}
const more = async (item) => { await btn('더보기').click(); await btn(item, dialog()).click(); };

// ───────────────────────── 필기 엔진·팜 리젝션 ─────────────────────────
await check('노트북 생성과 편집 화면', async () => {
  await page.goto(URL_);
  await newNotebook('CES 테스트');
  const first = await state();
  assert.equal(first.count, 1);
  assert.equal(first.title, '', '첫 쪽에 "표지" 같은 이름표를 붙이지 않는다');
  assert.equal(first.objects.length, 0);
  await page.locator('.side-tabs').getByRole('tab', { name: '개요' }).click();
  assert.equal(await page.locator('.toc-row').count(), 0, '개요는 비어 있다');
  await page.locator('.side-tabs').getByRole('tab', { name: '썸네일' }).click();
  // 이름 넣기를 켜고 만들면 첫 쪽에 큰 글씨로 들어간다
  await newNotebook('표지 시험', { cover: true });
  assert.deepEqual((await state()).objects.map((o) => o.text), ['표지 시험']);
  await openNotebook('CES 테스트');
});

await check('펜 필기: 좌표 정확도, 균일한 굵기(필압 끔), 자동 저장, 펜 전용 자동 켜짐', async () => {
  await btn('빨강').click();
  const a = await at(100, 100), b = await at(300, 200);
  await penStroke([a, b]);
  const s = await state();
  assert.equal(s.strokes.length, 1);
  const pts = s.strokes[0].points;
  assert.ok(Math.abs(pts[0] - 100) < 1 && Math.abs(pts[1] - 100) < 1, `start ${pts.slice(0, 2)}`);
  assert.ok(Math.abs(pts.at(-3) - 300) < 1 && Math.abs(pts.at(-2) - 200) < 1, `end ${pts.slice(-3)}`);
  assert.equal(s.strokes[0].pressure, true);
  assert.deepEqual([...new Set(pts.filter((_, i) => i % 3 === 2))], [0.5], '기본은 균일한 굵기');
  assert.equal(await btn('펜 전용').getAttribute('aria-pressed'), 'true');
  await saved();
});

await check('필압 켜기: 설정하면 압력 변화가 저장되고, 다시 끌 수 있다', async () => {
  const toggle = async (on) => { await more('설정 (펜·손바닥·E-Ink)'); await dialog().getByLabel('필압에 따라 굵기 바꾸기').setChecked(on); await btn('저장', dialog()).click(); };
  await toggle(true);
  await penStroke([await at(100, 240), await at(300, 260)]);
  const pts = (await state()).strokes.at(-1).points;
  assert.ok(new Set(pts.filter((_, i) => i % 3 === 2).map((v) => v.toFixed(2))).size > 2, '필압 변화');
  await toggle(false);
  await btn('실행 취소').click();
  assert.equal((await state()).strokes.length, 1);
});

await check('펜 전용: 손가락은 선을 만들지 않고, 확대 상태에서 이동만 한다', async () => {
  await settle();
  const c = await at(300, 500);
  await swipe(c, { x: c.x + 5, y: c.y - 60 });
  assert.equal((await state()).strokes.length, 1);
});

await check('팜 리젝션: 펜 필기 중 손바닥(터치)이 닿아도 선·스크롤·확대 없음', async () => {
  await settle();
  const before = await state();
  const a = await at(100, 400), b = await at(250, 400), palm = await at(400, 600);
  await pen('mousePressed', a, { buttons: 1 });
  await touch('touchStart', [{ ...palm, id: 1, r: 40 }]);
  await touch('touchStart', [{ ...palm, id: 1, r: 40 }, { x: palm.x + 60, y: palm.y + 20, id: 2 }]);
  for (let k = 1; k <= 8; k++) {
    await pen('mouseMoved', { x: a.x + ((b.x - a.x) * k) / 8, y: a.y }, { buttons: 1 });
    await touch('touchMove', [{ x: palm.x - k * 12, y: palm.y - k * 15, id: 1, r: 40 }, { x: palm.x + 60 + k * 14, y: palm.y + 20, id: 2 }]);
  }
  await pen('mouseReleased', b, { buttons: 0 });
  await touch('touchEnd', []);
  const after = await state();
  assert.equal(after.strokes.length, before.strokes.length + 1);
  assert.deepEqual(after.view, before.view);
  assert.equal(after.index, before.index);
  assert.ok(after.strokes.at(-1).points.filter((_, i) => i % 3 === 1).every((y) => Math.abs(y - 400) < 2));
});

await check('팜 리젝션: 손바닥이 먼저 닿아 움직여도 펜이 닿으면 화면을 되돌린다', async () => {
  await settle();
  await btn('확대').click(); await btn('확대').click();
  const before = (await state()).view;
  const palm = await at(300, 300);
  await touch('touchStart', [{ ...palm, id: 1 }]);
  for (let k = 1; k <= 4; k++) await touch('touchMove', [{ x: palm.x, y: palm.y - k * 15, id: 1 }]);
  const moved = (await state()).view;
  assert.notDeepEqual(moved, before);
  const b0 = await box(); const p = { x: b0.x + 200, y: b0.y + 200 };
  await pen('mousePressed', p, { buttons: 1 });
  assert.deepEqual((await state()).view, before);
  await pen('mouseMoved', { x: p.x + 50, y: p.y }, { buttons: 1 });
  await pen('mouseReleased', { x: p.x + 50, y: p.y });
  await touch('touchEnd', []);
});

await check('두 손가락 확대, 확대 상태 필기 좌표, 화면 회전 후 위치 유지', async () => {
  await btn('화면에 맞춤').count();
  await page.locator('button[title="화면에 맞춤"]').click();
  await settle();
  const s0 = await state();
  const c = await at(300, 400);
  await touch('touchStart', [{ x: c.x - 40, y: c.y, id: 1 }, { x: c.x + 40, y: c.y, id: 2 }]);
  for (let k = 1; k <= 6; k++) await touch('touchMove', [{ x: c.x - 40 - k * 15, y: c.y, id: 1 }, { x: c.x + 40 + k * 15, y: c.y, id: 2 }]);
  await touch('touchEnd', []);
  const s1 = await state();
  assert.ok(s1.view.scale > s0.view.scale * 1.8, `scale ${s0.view.scale} → ${s1.view.scale}`);
  assert.equal(s1.strokes.length, s0.strokes.length, '확대 중 선 없음');
  const a = await at(280, 380), b = await at(340, 420);
  await penStroke([a, b]);
  const s2 = await state();
  const pts = s2.strokes.at(-1).points;
  assert.ok(Math.abs(pts[0] - 280) < 1 && Math.abs(pts.at(-2) - 420) < 1, `${pts[0]},${pts.at(-2)}`);
  await sleep(100);
  const color = await pixel(await at(310, 400));
  assert.ok(color && color[0] > 150 && color[1] < 100, `확대 후 픽셀 ${color}`);
  await page.setViewportSize({ width: 600, height: 960 });
  await sleep(300);
  const rotated = await state();
  assert.deepEqual(rotated.strokes, s2.strokes);
  const visible = await pixel(await at(310, 400));
  assert.ok(visible && visible[0] > 150 && visible[1] < 100, `회전 후 픽셀 ${visible}`);
  const d = await at(310, 440), e = await at(330, 440);
  await penStroke([d, e]);
  assert.ok(Math.abs((await state()).strokes.at(-1).points[1] - 440) < 1);
  await page.setViewportSize({ width: VW, height: VH });
  await sleep(300);
  await page.locator('button[title="화면에 맞춤"]').click();
});

await check('pointercancel: 터치 획은 버리고 다음 입력이 정상 동작', async () => {
  await btn('펜 전용').click();
  await settle();
  const n = (await state()).strokes.length;
  const a = await at(100, 700);
  await touch('touchStart', [a]); await touch('touchMove', [{ x: a.x + 40, y: a.y }]); await touch('touchCancel', []);
  assert.equal((await state()).strokes.length, n);
  await swipe(a, { x: a.x + 80, y: a.y });
  assert.equal((await state()).strokes.length, n + 1, '일반 모드는 손가락 필기 허용');
  await page.mouse.move(a.x, a.y + 30); await page.mouse.down(); await page.mouse.move(a.x + 80, a.y + 30, { steps: 5 }); await page.mouse.up();
  assert.equal((await state()).strokes.length, n + 2, '마우스 필기');
  await btn('↶').count();
  await btn('실행 취소').click(); await btn('실행 취소').click();
  assert.equal((await state()).strokes.length, n);
  await btn('펜 전용').click();
});

await check('형광펜·지우개(획/부분)·실행 취소/다시 실행', async () => {
  await btn('형광펜').click();
  await penStroke([await at(80, 600), await at(400, 600)]);
  assert.equal((await state()).strokes.at(-1).tool, 'hl');
  const n = (await state()).strokes.length;
  await btn('지우개').click(); await btn('부분').click();
  await penStroke([await at(240, 570), await at(240, 630)]);
  assert.equal((await state()).strokes.length, n + 1, '부분 지우개가 둘로 분리');
  await btn('획 전체').click();
  await penStroke([await at(120, 570), await at(120, 630)]);
  assert.equal((await state()).strokes.length, n);
  await btn('실행 취소').click(); await btn('실행 취소').click();
  assert.equal((await state()).strokes.length, n);
  await btn('다시 실행').click();
  assert.equal((await state()).strokes.length, n + 1);
  await btn('실행 취소').click();
});

await check('펜 옆 버튼 지우개, 두 손가락 탭 실행 취소, 길게 멈춰 직선·직선 도구', async () => {
  await btn('펜').click();
  const n = (await state()).strokes.length;
  await penStroke([await at(80, 660), await at(300, 660)]);
  const a = await at(190, 640), b = await at(190, 680);
  await pen('mousePressed', a, { button: 'right', buttons: 2 });
  for (let k = 1; k <= 8; k++) await pen('mouseMoved', { x: a.x, y: a.y + ((b.y - a.y) * k) / 8 }, { button: 'right', buttons: 2 });
  await pen('mouseReleased', b, { button: 'right', buttons: 0 });
  assert.equal((await state()).strokes.length, n, '옆 버튼으로 지움');
  await settle();
  const c = await at(300, 400);
  await touch('touchStart', [{ x: c.x - 40, y: c.y, id: 1 }, { x: c.x + 40, y: c.y, id: 2 }]);
  await touch('touchEnd', []);
  assert.equal((await state()).strokes.length, n + 1, '두 손가락 탭으로 지우기 취소');
  await btn('실행 취소').click();
  assert.equal((await state()).strokes.length, n);
  // 길게 멈추면 직선
  const s = await at(80, 700), m = await at(190, 704), e = await at(300, 702);
  await pen('mousePressed', s, { buttons: 1 });
  for (const q of [m, e]) await pen('mouseMoved', q, { buttons: 1 });
  await sleep(900);
  await pen('mouseReleased', e);
  const line = (await state()).strokes.at(-1).points;
  assert.ok(line.filter((_, i) => i % 3 === 1).every((y) => Math.abs(y - line[1]) < 0.01), '수평 직선');
  await btn('직선').click();
  await penStroke([await at(80, 720), await at(200, 780), await at(300, 720)]);
  const ruled = (await state()).strokes.at(-1).points;
  assert.ok(ruled.filter((_, i) => i % 3 === 1).every((y) => Math.abs(y - 720) < 1.5), '직선 도구');
  await btn('직선').click();
  await btn('실행 취소').click(); await btn('실행 취소').click();
  assert.equal((await state()).strokes.length, n);
});

await check('올가미 선택·이동·삭제·실행 취소', async () => {
  await btn('올가미').click();
  const before = await state();
  await penStroke([await at(60, 560), await at(430, 560), await at(430, 640), await at(60, 640), await at(60, 560)]);
  assert.equal((await state()).selected.length, 1);
  await penStroke([await at(200, 600), await at(200, 660)]);
  const moved = (await state()).strokes.at(-1);
  assert.ok(Math.abs(moved.points[1] - before.strokes.at(-1).points[1] - 60) < 1.5);
  await btn('삭제', page.locator('.selbar')).click();
  assert.equal((await state()).strokes.length, before.strokes.length - 1);
  await btn('실행 취소').click(); await btn('실행 취소').click();
  assert.deepEqual((await state()).strokes, before.strokes);
  await btn('펜').click();
});

// ───────────────────────── 객체 편집 ─────────────────────────
await check('텍스트 상자: 한글/일문 입력(IME 조합), 이동·크기 조절·잠금·실행 취소', async () => {
  await btn('편집').click(); await btn('T 텍스트').click();
  const p = await at(80, 200);
  await page.mouse.click(p.x, p.y);
  await page.locator('.text-editor').waitFor();
  await B.cdp.send('Input.imeSetComposition', { text: 'ㅎ', selectionStart: 1, selectionEnd: 1 });
  await B.cdp.send('Input.imeSetComposition', { text: '한', selectionStart: 1, selectionEnd: 1 });
  await B.cdp.send('Input.insertText', { text: '한글 메모 English 日本語' });
  await sleep(1200);
  const draft = await page.evaluate(async () => { const t = window.__tourNote; await t.flush(); const db = await new Promise((r) => { const q = indexedDB.open('tour-note'); q.onsuccess = () => r(q.result); }); const row = await new Promise((r) => { const q = db.transaction('pages').objectStore('pages').get(t.pages[t.index].id); q.onsuccess = () => r(q.result); }); db.close(); return row.objects.map((o) => o.text); });
  assert.deepEqual(draft, ['한글 메모 English 日本語'], '입력 중 임시 저장');
  await btn('선택').click();
  assert.equal(await btn('선택').getAttribute('aria-pressed'), 'true', '편집 중 첫 클릭이 반영됨');
  let o = (await state()).objects[0];
  assert.equal(o.text, '한글 메모 English 日本語');
  const from = await at(o.x + 20, o.y + 8);
  await page.mouse.move(from.x, from.y); await page.mouse.down(); await page.mouse.move(from.x + 90, from.y + 60, { steps: 5 }); await page.mouse.up();
  const moved = (await state()).objects[0];
  assert.ok(moved.x > o.x + 30 && moved.y > o.y + 30);
  const h = await at(moved.x + moved.w, moved.y + moved.h);
  await page.mouse.move(h.x, h.y); await page.mouse.down(); const narrow = await at(moved.x + 120, moved.y + moved.h);
  await page.mouse.move(narrow.x, h.y, { steps: 5 }); await page.mouse.up();
  o = (await state()).objects[0];
  assert.ok(o.w < moved.w - 50 && o.h > moved.h, `줄바꿈 ${moved.w}x${moved.h} → ${o.w}x${o.h}`);
  await btn('잠금', page.locator('.selbar')).click();
  const g = await at(o.x + 10, o.y + 8);
  await page.mouse.move(g.x, g.y); await page.mouse.down(); await page.mouse.move(g.x + 80, g.y + 80, { steps: 4 }); await page.mouse.up();
  assert.equal((await state()).objects[0].x, o.x, '잠긴 객체는 이동 불가');
  await btn('실행 취소').click(); await btn('실행 취소').click();
  assert.equal((await state()).objects[0].w, moved.w);
  await btn('다시 실행').click();
});

await check('이미지: 파일 삽입, 비율 유지 크기 조절, 삭제·복구, 클립보드 붙여넣기, 카메라 입력', async () => {
  const png = await page.evaluate(() => { const c = document.createElement('canvas'); c.width = 3200; c.height = 1600; const x = c.getContext('2d'); x.fillStyle = '#0a7'; x.fillRect(0, 0, 3200, 1600); return c.toDataURL('image/jpeg').split(',')[1]; });
  const chooser = page.waitForEvent('filechooser');
  await btn('이미지').click();
  await (await chooser).setFiles({ name: 'photo.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(png, 'base64') });
  await page.waitForFunction(() => window.__tourNote.pages[window.__tourNote.index].objects.length === 2);
  const o = (await state()).objects[1];
  const dims = await page.waitForFunction(() => { const i = document.querySelector('.obj-image img'); return i?.naturalWidth ? [i.naturalWidth, i.naturalHeight] : null; });
  assert.deepEqual(await dims.jsonValue(), [2560, 1280]);
  const h = await at(o.x + o.w, o.y + o.h);
  await page.mouse.move(h.x, h.y); await page.mouse.down(); await page.mouse.move(h.x - 80, h.y - 5, { steps: 5 }); await page.mouse.up();
  const r = (await state()).objects[1];
  assert.ok(r.w < o.w && Math.abs(r.w / r.h - 2) < 0.01);
  await btn('삭제', page.locator('.selbar')).click();
  assert.equal((await state()).objects.length, 1);
  await btn('실행 취소').click();
  assert.equal((await state()).objects.length, 2);
  const cam = page.waitForEvent('filechooser');
  await btn('카메라').click();
  const input = (await cam).element();
  assert.equal(await input.getAttribute('capture'), 'environment');
  await input.evaluate((el) => el.remove());
  await page.evaluate((b64) => {
    const dt = new DataTransfer(); dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], 'clip.jpg', { type: 'image/jpeg' }));
    document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt }));
  }, png);
  await page.waitForFunction(() => window.__tourNote.pages[window.__tourNote.index].objects.length === 3);
  await btn('실행 취소').click();
});

await check('사진 끌어다 놓기와 줄 종이 타이핑', async () => {
  await btn('편집').click();
  const before = (await state()).objects.length;
  const p = await at(450, 700);
  await page.evaluate(({ x, y }) => new Promise((done) => {
    const c = document.createElement('canvas'); c.width = 300; c.height = 200; c.getContext('2d').fillRect(0, 0, 300, 200);
    c.toBlob((blob) => {
      const dt = new DataTransfer(); dt.items.add(new File([blob], 'drop.png', { type: 'image/png' }));
      const target = document.querySelector('.stage');
      target.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, clientX: x, clientY: y, bubbles: true, cancelable: true }));
      target.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, clientX: x, clientY: y, bubbles: true, cancelable: true }));
      done();
    });
  }), p);
  await page.waitForFunction((n) => window.__tourNote.pages[window.__tourNote.index].objects.length === n + 1, before);
  const img = (await state()).objects.at(-1);
  assert.ok(Math.abs(img.x + img.w / 2 - 450) < img.w / 2 && img.x + img.w <= (await state()).width + 0.1);
  await btn('실행 취소').click();
  await more('종이 변경'); await dialog().locator('select').nth(0).selectOption('legal'); await btn('적용', dialog()).click();
  await btn('T 텍스트').click();
  const q = await at(30, 745); await page.mouse.click(q.x, q.y);
  await page.keyboard.type('line one'); await page.keyboard.press('Enter'); await page.keyboard.type('line two');
  await btn('선택').click();
  const t = (await state()).objects.at(-1);
  assert.equal(t.x, 70); assert.equal(t.text, 'line one\nline two'); assert.ok(t.w > 450);
  await page.screenshot({ path: `${OUT}/shot-typing.png` });
  await btn('실행 취소').click(); await btn('실행 취소').click();
  assert.equal((await state()).objects.length, before);
  await btn('필기').click(); await btn('읽기').click(); await btn('편집').click();
});

await check('링크: 내부 페이지 링크는 읽기 모드에서 이동, 읽기 모드는 편집 차단', async () => {
  await btn('+ 페이지').click(); await btn('추가', dialog()).click();
  await page.waitForFunction(() => window.__tourNote.pages.length === 2);
  await btn('편집').click(); await btn('링크').click();
  await dialog().locator('input[type=text]').fill('표지로');
  await dialog().locator('select').selectOption({ index: 1 });
  await btn('확인', dialog()).click();
  const o = (await state()).objects[0];
  await btn('읽기').click();
  const q = await at(300, 600);
  await penStroke([q, { x: q.x + 40, y: q.y }]);
  assert.equal((await state()).strokes.length, 0);
  await settle();
  const l = await at(o.x + 10, o.y + 10);
  await page.mouse.click(l.x, l.y);
  assert.equal((await state()).index, 0);
});

await check('손가락 쓸기로 페이지 이동 / 필기 모드 펜 전용에서도 가능', async () => {
  const c = await at(300, 400);
  await swipe({ x: c.x + 120, y: c.y }, { x: c.x - 120, y: c.y });
  assert.equal((await state()).index, 1);
  await swipe({ x: c.x - 120, y: c.y }, { x: c.x + 120, y: c.y });
  assert.equal((await state()).index, 0);
  await btn('필기').click();
});

// ───────────────────────── 종이·페이지·검색 ─────────────────────────
await check('종이 12종과 크기 변경 후에도 내용 유지, 실행 취소', async () => {
  const before = await state();
  for (const t of ['lined', 'grid', 'dot', 'legal', 'cornell', 'checklist', 'mandalart', 'quadrant', 'weekly', 'monthly', 'visit', 'blank']) {
    await more('종이 변경');
    await dialog().locator('select').nth(0).selectOption(t);
    await btn('적용', dialog()).click();
    const s = await state();
    assert.equal(s.paper.template, t);
    assert.deepEqual(s.strokes, before.strokes); assert.deepEqual(s.objects, before.objects);
  }
  await more('종이 변경');
  await dialog().locator('select').nth(2).selectOption('a5');
  await dialog().locator('select').nth(3).selectOption('landscape');
  await dialog().locator('.paper-preview canvas').waitFor();
  await btn('적용', dialog()).click();
  const s = await state();
  assert.equal(s.strokes.length, before.strokes.length);
  assert.ok(s.width > s.height);
  assert.ok(s.objects.every((o) => o.x >= -0.1 && o.y >= -0.1 && o.x + o.w <= s.width + 0.1 && o.y + o.h <= s.height + 0.1));
  await btn('실행 취소').click();
  assert.deepEqual((await state()).strokes, before.strokes);
});

await check('페이지 속성·복제·드래그 순서 변경·삭제와 복구·북마크', async () => {
  await more('현재 페이지 관리 (속성·복제·복사·삭제)');
  await btn('페이지 속성 (제목·목차)', dialog()).click();
  await dialog().locator('input[type=text]').nth(0).fill('A전자 조사');
  await dialog().locator('input[list=sections]').fill('1홀/A');
  await btn('저장', dialog()).click();
  await more('현재 페이지 관리 (속성·복제·복사·삭제)');
  await btn('복제', dialog()).click();
  await page.waitForFunction(() => window.__tourNote.pages.length === 3);
  let s = await state();
  assert.equal(s.index, 1); assert.match(s.title, /복사본/); assert.equal(s.strokes.length > 0, true);
  const ids = () => page.evaluate(() => window.__tourNote.pages.map((p) => p.id));
  const order = await ids();
  const handle = page.locator('.thumb[data-index="2"] .handle');
  const hb = await handle.boundingBox(); const list = await page.locator('.side-list').boundingBox();
  await page.mouse.move(hb.x + 5, hb.y + 5); await page.mouse.down();
  await page.mouse.move(hb.x + 5, list.y + 45, { steps: 8 }); await sleep(150); await page.mouse.up();
  await sleep(400);
  const reordered = await ids();
  assert.equal(reordered[0], order[2], `${order} → ${reordered}`);
  assert.equal((await state()).id, order[1], '현재 페이지 유지');
  await more('현재 페이지 관리 (속성·복제·복사·삭제)');
  await btn('삭제', dialog()).click(); await btn('삭제', dialog()).click();
  await page.waitForFunction(() => window.__tourNote.pages.length === 2);
  await more('삭제한 페이지');
  await btn('복구', dialog()).click();
  await page.waitForFunction(() => window.__tourNote.pages.length === 3);
  await btn('북마크').click();
  await btn('북마크', page.locator('.side-tabs')).count();
  await page.locator('.side-tabs').getByRole('tab', { name: '북마크' }).click();
  assert.equal(await page.locator('.toc-row').count(), 1);
  await page.locator('.side-tabs').getByRole('tab', { name: '개요' }).click();
  assert.ok((await page.locator('.toc-section .toc-title').allTextContents()).includes('1홀'));
  // 개요 추가: 현재 쪽에 이름을 붙이면 목록에 쪽 번호와 함께 올라가고, 비우면 빠진다
  await btn('+ 개요 추가').click();
  await dialog().locator('input[type=text]').fill('일정정리');
  await btn('확인', dialog()).click();
  const entry = page.locator('.toc-row', { hasText: '일정정리' });
  assert.equal((await entry.locator('.toc-num').textContent()).trim(), String((await state()).index + 1));
  // 이미 올린 개요는 ✎ 로 이름을 고친다
  await page.getByRole('button', { name: '일정정리 이름 고치기' }).click();
  await dialog().locator('input[type=text]').fill('일정 요약');
  await btn('확인', dialog()).click();
  await page.locator('.toc-row', { hasText: '일정 요약' }).waitFor();
  assert.equal(await page.locator('.toc-row', { hasText: '일정정리' }).count(), 0);
  // 묶음 제목(태그)도 이름을 고칠 수 있다
  await page.getByRole('button', { name: '1홀 이름 고치기' }).click();
  await dialog().locator('input').fill('2홀');
  await btn('확인', dialog()).click();
  await page.waitForFunction(() => [...document.querySelectorAll('.toc-section .toc-title')].some((e) => e.textContent === '2홀'));
  await page.getByRole('button', { name: '2홀 이름 고치기' }).click();
  await dialog().locator('input').fill('1홀');
  await btn('확인', dialog()).click();
  await page.waitForFunction(() => [...document.querySelectorAll('.toc-section .toc-title')].some((e) => e.textContent === '1홀'));
  // 들여쓰기: 한 단계 하위로 내리면 왼쪽 여백이 16px 늘고, 고침 창에도 유지된다
  const pad = () => page.locator('.toc-row', { hasText: '일정 요약' }).evaluate((e) => parseFloat(e.style.paddingLeft));
  const before = await pad();
  await page.getByRole('button', { name: '일정 요약 이름 고치기' }).click();
  await dialog().locator('select').selectOption('1');
  await btn('확인', dialog()).click();
  await page.waitForFunction((b) => [...document.querySelectorAll('.toc-row')].some((e) => e.textContent.includes('일정 요약') && parseFloat(e.style.paddingLeft) === b + 16), before);
  await page.getByRole('button', { name: '일정 요약 이름 고치기' }).click();
  assert.equal(await dialog().locator('select').inputValue(), '1');
  await btn('개요에서 빼기', dialog()).click();
  assert.equal(await page.locator('.toc-row', { hasText: '일정 요약' }).count(), 0);
  await page.locator('.side-tabs').getByRole('tab', { name: '썸네일' }).click();
});

await check('검색 결과 클릭 이동', async () => {
  await btn('3 / 3').count();
  await btn('다음 ›').isDisabled();
  await btn('검색').click();
  await page.locator('.search-panel input').fill('한글메모');
  const hit = page.locator('.hit').first();
  await hit.waitFor();
  const n = Number((await hit.locator('b').textContent()).match(/(\d+)쪽/)[1]);
  await hit.click();
  assert.equal((await state()).index, n - 1);
  await btn('닫기', page.locator('.search-panel')).click();
});

await check('펜 두 자루: 각각 색·굵기를 저장하고 번갈아 쓴다', async () => {
  await newNotebook('두 자루 펜');
  await settle();
  await btn('필기').click();
  await btn('펜 1').click();
  await btn('검정', page.locator('.toolbar')).click();
  await btn('펜 2').click();
  await btn('파랑', page.locator('.toolbar')).click();
  await penStroke([await at(100, 150), await at(300, 160)]); await saved();
  await btn('펜 1').click();
  assert.equal(await btn('펜 1').getAttribute('aria-pressed'), 'true');
  await penStroke([await at(100, 250), await at(300, 260)]); await saved();
  const colors = await page.evaluate(() => window.__tourNote.pages[window.__tourNote.index].strokes.map((s) => s.color));
  assert.deepEqual(colors.slice(-2), ['#1d4ed8', '#111111'], '펜 2는 파랑, 펜 1은 검정');
  // 다시 펜 2로 돌아가도 파랑이 유지된다
  await btn('펜 2').click();
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('tour-note-settings')).penColor), '#1d4ed8');
});

await check('화면 고정(자물쇠): 켜면 확대·휠·두 손가락으로 화면이 바뀌지 않고, 풀면 다시 된다', async () => {
  await newNotebook('화면 고정');
  await settle();
  const zoom = () => page.locator('.pager button[title="화면에 맞춤"]').textContent();
  const before = await zoom();
  await page.locator('.pager button[aria-label="화면 고정"]').click();
  const plus = () => page.evaluate(() => document.querySelector('button[aria-label="확대"]').click());
  await plus();
  assert.equal(await zoom(), before, '잠금 중에는 확대되지 않음');
  const c = await at(300, 400);
  await page.mouse.move(c.x, c.y);
  await page.keyboard.down('Control'); await page.mouse.wheel(0, -300); await page.keyboard.up('Control');
  assert.equal(await zoom(), before, '잠금 중에는 휠 확대도 막힘');
  await page.locator('.pager button[aria-label="화면 고정 풀기"]').click();
  await plus();
  await page.waitForFunction((b) => document.querySelector('.pager button[title="화면에 맞춤"]').textContent !== b, before);
});

await check('넓게 보기에서도 ☰ 인덱스 버튼으로 목차를 열고, 항목을 누르면 이동하며 닫힌다', async () => {
  await page.locator('button[aria-label="전체 화면"]').click();
  assert.equal(await page.locator('.sidebar').isVisible(), false, '넓게 보기에서는 인덱스가 감춰져 있음');
  await page.locator('.focus-bar button[aria-label="인덱스"]').click();
  await page.waitForFunction(() => { const s = document.querySelector('.sidebar'); return s && getComputedStyle(s).display !== 'none' && s.getBoundingClientRect().width > 100; });
  await page.locator('.sidebar .toc-row, .sidebar .thumb').first().click();
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.sidebar')).display === 'none');
  await page.locator('.focus-bar button[aria-label="전체 화면 종료"]').click();
});

await check('여러 노트북 격리, 다른 노트북으로 복사, 복제, 휴지통 복구', async () => {
  await newNotebook('MWC 테스트');
  assert.equal((await state()).strokes.length, 0);
  await penStroke([await at(50, 50), await at(90, 90)]);
  await saved();
  await openNotebook('CES 테스트');
  assert.equal((await state()).count, 3);
  await more('현재 페이지 관리 (속성·복제·복사·삭제)');
  await btn('다른 노트북으로 복사', dialog()).click();
  await btn('복사', dialog()).click();
  await page.getByText('복사했습니다.').waitFor();
  const source = await state();
  await openNotebook('MWC 테스트');
  const copied = await page.evaluate(() => window.__tourNote.pages.map((p) => ({ s: p.strokes.length, o: p.objects.length })));
  assert.deepEqual(copied, [{ s: 1, o: 0 }, { s: source.strokes.length, o: source.objects.length }]);
  await page.goto(URL_ + '#/');
  const base = await page.locator('.nb').count();
  await btn('MWC 테스트 메뉴').click(); await btn('복제', dialog()).click();
  await page.locator('.nb-open', { hasText: 'MWC 테스트 복사본' }).waitFor();
  await btn('MWC 테스트 복사본 메뉴').click(); await btn('삭제', dialog()).click(); await btn('삭제', dialog()).click();
  await page.waitForFunction((n) => document.querySelectorAll('.nb').length === n, base);
  await btn('휴지통').click(); await btn('복구', dialog()).click();
  await page.waitForFunction((n) => document.querySelectorAll('.nb').length === n, base + 1);
});

await check('새로고침과 브라우저 종료 후 데이터·마지막 페이지 유지', async () => {
  await openNotebook('CES 테스트');
  await page.locator('.thumb[data-index="2"] .thumb-open').click();
  await penStroke([await at(60, 60), await at(120, 60)]);
  const before = await state();
  await saved(); await sleep(600);
  await page.reload(); await page.locator('.stage').waitFor(); await sleep(400);
  assert.equal((await state()).index, 2);
  assert.deepEqual((await state()).strokes, before.strokes);
  // 저장 대기 시간 안에 바로 탭을 숨기고 종료
  await penStroke([await at(60, 90), await at(120, 90)]);
  const n = (await state()).strokes.length;
  await sleep(700);
  await B.ctx.close();
  B = await launch(B.dir); page = B.page;
  await openNotebook('CES 테스트');
  assert.equal((await state()).index, 2);
  assert.equal((await state()).strokes.length, n);
});

await check('같은 노트북을 두 번째 탭에서 열면 읽기 전용', async () => {
  const second = await B.ctx.newPage();
  await second.goto(page.url());
  await second.getByText('다른 탭에서 열려 있어 읽기 전용').waitFor();
  await second.close();
});

await check('저장 실패 시 실패 표시·경고, 기존 데이터 보존, 복구 후 재시도 저장', async () => {
  const n = (await state()).strokes.length;
  await page.evaluate(() => {
    window.__put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function () { throw new DOMException('full', 'QuotaExceededError'); };
  });
  await penStroke([await at(60, 130), await at(120, 130)]);
  await page.getByText('저장에 실패했습니다').waitFor();
  assert.equal(await page.locator('.save-status').textContent(), '저장 실패!');
  assert.match(await dialog().textContent(), /저장 공간이 부족/);
  await btn('닫기', dialog()).click();
  await page.evaluate(() => { IDBObjectStore.prototype.put = window.__put; });
  await page.waitForFunction(() => document.querySelector('.save-status')?.textContent === '저장됨', null, { timeout: 12000 });
  await page.reload(); await page.locator('.stage').waitFor(); await sleep(300);
  assert.equal((await state()).strokes.length, n + 1);
});

// ───────────────────────── 오프라인·PDF·백업 ─────────────────────────
async function samplePdf(count) {
  const d = await PDFDocument.create(); const f = await d.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= count; i++) { const p = d.addPage([768, 1024]); p.drawText(`Sample exhibitor page ${i}`, { x: 60, y: 940, size: 32, font: f }); for (let k = 0; k < 30; k++) p.drawText(`Booth research line ${k} for page ${i}`, { x: 60, y: 880 - k * 24, size: 14, font: f }); }
  return Buffer.from(await d.save());
}
async function importPdf(buffer, name) {
  await page.goto(URL_ + '#/');
  const chooser = page.waitForEvent('filechooser');
  await btn('PDF 가져오기').click();
  await (await chooser).setFiles(typeof buffer === 'string' ? buffer : { name, mimeType: 'application/pdf', buffer });
  await page.waitForFunction(() => location.hash.startsWith('#/n/') && window.__tourNote?.pages.length > 1, null, { timeout: 180000 });
  await page.locator('.stage').waitFor();
}
const backgroundInk = () => page.waitForFunction(() => {
  const c = document.querySelector('.stage canvas'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  let n = 0; for (let i = 0; i < d.length; i += 16) if (d[i + 3] === 255 && d[i] < 100 && d[i + 1] < 100 && d[i + 2] < 100) n++;
  return n > 30;
}, null, { timeout: 30000 });
async function download(click) {
  const wait = page.waitForEvent('download', { timeout: 180000 });
  await click();
  await page.locator('dialog[open] a[download]').click({ timeout: 180000 });
  const d = await wait; const path = join(OUT, d.suggestedFilename()); await d.saveAs(path); return path;
}

await check('오프라인: 서비스 워커 캐시 후 재실행·편집·저장·PDF 가져오기·검색·출력', async () => {
  await page.goto(URL_);
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => {}));
  await page.reload();
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await B.ctx.setOffline(true);
  server.kill(); await sleep(500);
  await page.reload();
  await openNotebook('CES 테스트');
  const n = (await state()).strokes.length;
  await penStroke([await at(60, 170), await at(120, 170)]);
  await saved();
  await page.reload(); await page.locator('.stage').waitFor(); await sleep(300);
  assert.equal((await state()).strokes.length, n + 1);
  await importPdf(await samplePdf(3), 'offline-sample.pdf');
  await backgroundInk();
  await btn('검색').click(); await page.locator('.search-panel input').fill('exhibitor page 3');
  await page.locator('.hit').first().click();
  assert.equal((await state()).index, 2);
  await btn('닫기', page.locator('.search-panel')).click();
  await btn('편집').click(); await btn('T 텍스트').click();
  const q = await at(60, 600); await page.mouse.click(q.x, q.y); await page.keyboard.insertText('오프라인 한글 메모'); await btn('선택').click();
  await btn('필기').click();
  const path = await download(async () => { await more('PDF 내보내기'); await btn('전체 3쪽', dialog()).click(); });
  const out = await PDFDocument.load(readFileSync(path));
  assert.equal(out.getPageCount(), 3);
});
const server2 = spawn(process.execPath, ['scripts/serve.mjs', String(PORT)], { stdio: 'ignore' });
await B.ctx.setOffline(false);
for (let i = 0; i < 60; i++) { try { await fetch(URL_); break; } catch { await sleep(200); } }

await check('전체 백업 → 다른 브라우저 프로필에서 복원 → 편집 가능, 손상 파일은 거부', async () => {
  await page.goto(URL_ + '#/');
  const names = await page.locator('.nb-open strong').allTextContents();
  const path = await download(() => btn('전체 백업').click());
  await page.waitForFunction(() => !document.body.textContent.includes('마지막 백업: 없음'));
  await openNotebook('CES 테스트');
  const source = await page.evaluate(() => window.__tourNote.pages.map((p) => ({ strokes: p.strokes, objects: p.objects, paper: p.paper, title: p.title })));
  const main = B;
  B = await launch(); page = B.page;
  try {
    const restore = async (file) => {
      await page.goto(URL_ + '#/');
      const chooser = page.waitForEvent('filechooser');
      await btn('백업 가져오기').click();
      await (await chooser).setFiles(file);
    };
    await restore(path);
    await btn('가져오기', dialog()).click();
    await page.waitForFunction((n) => document.querySelectorAll('.nb').length === n, names.length);
    await openNotebook('CES 테스트');
    const copy = await page.evaluate(() => window.__tourNote.pages.map((p) => ({ strokes: p.strokes, objects: p.objects.map((o) => ({ ...o, pageId: undefined })), paper: p.paper, title: p.title })));
    assert.deepEqual(JSON.parse(JSON.stringify(copy)), JSON.parse(JSON.stringify(source.map((p) => ({ ...p, objects: p.objects.map((o) => ({ ...o, pageId: undefined })) })))));
    await penStroke([await at(60, 220), await at(120, 220)]);
    await saved();
    const broken = join(OUT, 'broken.ssbnote');
    writeFileSync(broken, readFileSync(path).subarray(0, 4000));
    await restore(broken);
    await page.getByText('가져오기에 실패했습니다').waitFor();
    await btn('닫기', dialog()).click();
    assert.equal(await page.locator('.nb').count(), names.length);
  } finally {
    await B.ctx.close(); B = main; page = main.page;
  }
});

await check('기기 간 왕복: A 백업 → B 가져오기·수정 → A 병합, 충돌은 둘 다 보존', async () => {
  const A = B;
  const exportFrom = async () => { await page.goto(URL_ + '#/'); return download(async () => { await btn('왕복 테스트 메뉴').click(); await btn('백업', dialog()).click(); }); };
  const importFile = async (file) => { await page.goto(URL_ + '#/'); const c = page.waitForEvent('filechooser'); await btn('백업 가져오기').click(); await (await c).setFiles(file); };
  const draw = async (y) => { await penStroke([await at(60, y), await at(200, y)]); await saved(); };
  const addPage = async () => { await btn('+ 페이지').click(); await btn('추가', dialog()).click(); await sleep(300); };
  const dump = () => page.evaluate(() => window.__tourNote.pages.map((p) => `${p.title}:${p.strokes.length}`));
  await newNotebook('왕복 테스트');
  await draw(100); await addPage(); await draw(100);
  const first = await exportFrom();
  const other = await launch();
  try {
    B = other; page = B.page;
    await page.goto(URL_);
    await importFile(first);
    await btn('가져오기', dialog()).click();
    await page.locator('.nb-open', { hasText: '왕복 테스트' }).waitFor();
    await openNotebook('왕복 테스트');
    await page.locator('.thumb[data-index="0"] .thumb-open').click();
    await draw(160);                      // B만 1쪽 수정
    await page.locator('.thumb[data-index="1"] .thumb-open').click();
    await draw(160); await addPage(); await draw(100); // B: 2쪽 수정, 3쪽 추가
    const back = await exportFrom();
    B = A; page = A.page;
    await openNotebook('왕복 테스트');
    await page.locator('.thumb[data-index="1"] .thumb-open').click();
    await draw(220); await draw(260);     // A도 2쪽 수정 → 충돌
    const mergeIn = async (file) => {
      await importFile(file);
      await btn('병합 (미리 보기)', dialog()).click();
      await page.getByText('병합 미리 보기').waitFor();
      const text = await dialog().textContent();
      await btn('병합 적용', dialog()).click();
      await page.getByText('병합했습니다').first().waitFor();
      return text;
    };
    const preview = await mergeIn(back);
    assert.match(preview, /충돌 \(둘 다 보존\) 1쪽/); assert.match(preview, /새 페이지 1쪽/); assert.match(preview, /상대 변경 반영 1쪽/);
    assert.equal(await page.locator('.nb-open', { hasText: '왕복 테스트' }).count(), 1, '노트북이 늘지 않음');
    await openNotebook('왕복 테스트');
    const merged = await dump();
    assert.equal(merged.length, 4, merged.join());
    assert.deepEqual(merged.map((x) => x.split(':')[1]), ['2', '3', '2', '1'], merged.join());
    assert.match(merged[2], /충돌 사본/);
    // 병합 결과를 B로 보내면 B도 같아지고, 같은 파일을 다시 합쳐도 늘지 않는다
    const final = await exportFrom();
    B = other; page = other.page;
    await mergeIn(final); await mergeIn(final);
    await openNotebook('왕복 테스트');
    assert.deepEqual(await dump(), merged);
  } finally {
    B = A; page = A.page; await other.ctx.close();
  }
});

await check('Drive 동기화(가짜 Apps Script): 설정·보내기·새 기기 받기·수정·되돌려 보내기', async () => {
  const drive = createFakeDrive('e2e-secret-0123456789');
  const URL_GAS = 'https://script.google.com/macros/s/TEST_DEPLOYMENT/exec';
  const connect = async (ctx) => ctx.route('https://script.google.com/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: drive.post(route.request().postData()) }));
  const row = (name) => dialog().locator('.sync-row', { hasText: name });
  // 이 노트북 하나만 골라 동기화(나머지 선택은 모두 푼다)
  const syncOnly = async (name) => {
    await dialog().locator('.sync-row input').evaluateAll((els) => els.forEach((e) => { if (e.checked) e.click(); }));
    await row(name).first().locator('input').check();
    await dialog().getByRole('button', { name: '선택한 1개 동기화' }).click();
  };
  const configure = async (secret) => {
    await btn('Drive 동기화').click();
    await dialog().locator('input[type=url]').fill(URL_GAS);
    await dialog().locator('input[type=password]').fill(secret);
    await btn('연결 확인 후 저장', dialog()).click();
  };
  // 서비스 워커를 거치지 않는 외부 요청이므로 컨텍스트 라우팅으로 가로챈다
  const A = B; await connect(A.ctx);
  const other = await launch(); await connect(other.ctx);
  try {
    await page.goto(URL_ + '#/');
    await configure('wrong-secret-000000');
    await page.getByText('비밀번호가 일치하지 않습니다').waitFor();
    await btn('닫기', dialog()).click();
    await configure('e2e-secret-0123456789');
    await row('왕복 테스트').first().waitFor();
    await syncOnly('왕복 테스트');
    await page.getByText('동기화했습니다.').first().waitFor();
    B = other; page = other.page;
    await page.goto(URL_ + '#/');
    await configure('e2e-secret-0123456789');
    await syncOnly('왕복 테스트');
    await btn('병합 적용', dialog()).click();
    await openNotebook('왕복 테스트');
    const n = (await state()).strokes.length;
    await penStroke([await at(60, 300), await at(200, 300)]); await saved();
    await page.goto(URL_ + '#/');
    await btn('Drive 동기화').click();
    await syncOnly('왕복 테스트');
    await page.getByText('동기화했습니다.').first().waitFor();
    B = A; page = A.page;
    await page.goto(URL_ + '#/');
    await btn('Drive 동기화').click();
    await dialog().getByText('Drive에 새 내용 있음').or(dialog().getByText('양쪽에 변경 있음')).first().waitFor();
    await syncOnly('왕복 테스트');
    await page.getByText('병합 미리 보기').waitFor();
    await btn('병합 적용', dialog()).click();
    await page.getByText('동기화했습니다.').first().waitFor();
    await openNotebook('왕복 테스트');
    await page.locator('.thumb[data-index="0"] .thumb-open').click();
    const first = await page.evaluate(() => window.__tourNote.pages[window.__tourNote.index].strokes.length);
    assert.ok((await page.evaluate(() => window.__tourNote.pages.map((p) => p.strokes.length))).includes(n + 1), `${first} ${n}`);
    // 전체 동기화: 한 번에 모든 노트북
    await page.goto(URL_ + '#/');
    await btn('Drive 동기화').click();
    await dialog().locator('.sync-all input').check();
    await dialog().getByRole('button', { name: /^선택한 \d+개 동기화$/ }).click();
    await page.getByText(/개 노트북을 동기화했습니다/).waitFor();
  } finally { B = A; page = A.page; await other.ctx.close(); await A.ctx.unroute('https://script.google.com/**'); }
});

await check('태그 버튼과 마지막 쪽에서 밀어 새 쪽 만들기(빈 쪽에는 만들지 않음)', async () => {
  await newNotebook('새 쪽 밀기');
  await settle();
  const c = await at(300, 500);
  const count = async () => (await state()).count;
  await swipe({ x: c.x + 120, y: c.y }, { x: c.x - 120, y: c.y });
  assert.equal(await count(), 1, '빈 쪽에서는 만들지 않음');
  await penStroke([await at(100, 100), await at(300, 120)]);
  await settle();
  await swipe({ x: c.x + 120, y: c.y }, { x: c.x - 120, y: c.y });
  await page.waitForFunction(() => window.__tourNote.pages.length === 2 && window.__tourNote.index === 1);
  await btn('되돌리기').click();
  await page.waitForFunction(() => window.__tourNote.pages.length === 1);
  await btn('🏷 태그').click();
  await dialog().locator('input[type=text]').nth(1).fill('1홀/A전자');
  await btn('저장', dialog()).click();
  assert.equal(await page.locator('.tag-btn').textContent(), '🏷 A전자');
});

await check('E-Ink 빠른 필기: 바로 그리고 바로 저장, 화면 정리는 쉰 뒤에 한 번', async () => {
  await newNotebook('이잉크 필기');
  const eink = async (on) => { await more('설정 (펜·손바닥·E-Ink)'); await dialog().getByLabel('E-Ink 모드').setChecked(on); await btn('저장', dialog()).click(); await sleep(200); };
  await eink(true);
  const alpha = (layer, p) => page.evaluate(({ layer, x, y }) => {
    const c = document.querySelectorAll('.stage canvas')[layer]; const r = c.getBoundingClientRect(); const k = c.width / r.width;
    const d = c.getContext('2d').getImageData(Math.round((x - r.left) * k) - 2, Math.round((y - r.top) * k) - 2, 5, 5).data;
    return d.some((v, i) => i % 4 === 3 && v > 100);
  }, { layer, ...p });
  const stored = () => page.evaluate(() => new Promise((done, fail) => {
    const open = indexedDB.open('tour-note');
    open.onerror = () => fail(open.error);
    open.onsuccess = () => { const q = open.result.transaction('pages').objectStore('pages').get(window.__tourNote.pages[window.__tourNote.index].id); q.onsuccess = () => { done(q.result?.strokes.length ?? 0); open.result.close(); }; };
  }));
  // 긋는 중에 이미 보인다
  const a = await at(100, 150), b = await at(300, 150), mid = await at(150, 150);
  await pen('mousePressed', a, { buttons: 1 });
  assert.equal(await alpha(2, a), true, '첫 점');
  for (let k = 1; k <= 8; k++) await pen('mouseMoved', { x: a.x + ((b.x - a.x) * k) / 8, y: a.y }, { buttons: 1 });
  assert.equal(await alpha(2, mid), true, '긋는 중');
  await pen('mouseReleased', b, { buttons: 0 });
  await penStroke([await at(100, 220), await at(300, 220)]);
  // 정리 전: 저장은 끝났고, 선은 입력 층에만 있다
  await sleep(250);
  assert.equal(await stored(), 2, '펜을 떼면 바로 저장');
  assert.equal(await alpha(1, mid), false, '아직 정리 전');
  assert.equal(await alpha(2, mid), true);
  // 쉬면 필기 층으로 옮기고 입력 층을 비운다
  await sleep(1600);
  assert.equal(await alpha(1, mid), true, '정리 후');
  assert.equal(await alpha(2, mid), false);
  // 정리 전에 되돌리기·쪽 이동을 해도 어긋나지 않는다
  await penStroke([await at(100, 290), await at(300, 290)]);
  await page.keyboard.press('Control+z');
  await sleep(200);
  assert.equal((await state()).strokes.length, 2);
  assert.equal(await alpha(1, await at(150, 290)), false);
  assert.equal(await alpha(2, await at(150, 290)), false);
  await penStroke([await at(100, 290), await at(300, 290)]);
  await page.reload();
  await page.locator('.stage').waitFor(); await sleep(600);
  assert.equal((await state()).strokes.length, 3, '바로 닫아도 남는다');
  await eink(false);
});

await check('E-Ink 모드, 전체 화면 진입·종료, 선택 페이지 PDF 출력', async () => {
  await openNotebook('CES 테스트');
  await more('설정 (펜·손바닥·E-Ink)');
  await dialog().getByLabel('E-Ink 모드').check(); await btn('저장', dialog()).click();
  assert.equal(await page.evaluate(() => document.documentElement.classList.contains('eink')), true);
  await page.screenshot({ path: `${OUT}/shot-eink.png` });
  await more('설정 (펜·손바닥·E-Ink)');
  await dialog().getByLabel('E-Ink 모드').uncheck(); await btn('저장', dialog()).click();
  await btn('전체 화면').click();
  assert.equal(await page.locator('.topbar').isVisible(), false);
  for (const hidden of ['.topbar', '.toolbar', '.pager']) assert.equal(await page.locator(hidden).isVisible(), false, hidden);
  await page.screenshot({ path: `${OUT}/shot-focus.png` });
  // 도구를 펼쳐 지우개를 고르고, 종이를 건드리면 닫힌다
  await page.locator('.focus-bar button[title="도구 열기·닫기"]').click();
  await btn('지우개', page.locator('.toolbar')).click();
  await page.screenshot({ path: `${OUT}/shot-focus-tools.png` });
  assert.match(await page.locator('.focus-bar button[title="도구 열기·닫기"]').textContent(), /지우개/);
  const box = await page.locator('.stage').boundingBox();
  await page.mouse.click(box.x + 20, box.y + box.height - 20);
  assert.equal(await page.locator('.toolbar').isVisible(), false);
  await btn('막대 접기').click();
  assert.equal(await page.locator('.focus-bar button[title="페이지 이동"]').isVisible(), false);
  await page.screenshot({ path: `${OUT}/shot-focus-folded.png` });
  await btn('막대 펴기').click();
  await btn('전체 화면 종료').click();
  for (const shown of ['.topbar', '.toolbar', '.pager']) assert.equal(await page.locator(shown).isVisible(), true, shown);
  const path = await download(async () => { await more('PDF 내보내기'); await dialog().locator('input').fill('1, 3'); await btn('선택 페이지', dialog()).click(); });
  assert.equal((await PDFDocument.load(readFileSync(path))).getPageCount(), 2);
});

await check('앱 업데이트(새 서비스 워커) 적용 후 데이터 유지', async () => {
  await page.goto(URL_ + '#/');
  const count = await page.locator('.nb').count();
  const sw = readFileSync('dist/sw.js', 'utf8');
  copyFileSync('dist/sw.js', join(OUT, 'sw.orig.js'));
  try {
    writeFileSync('dist/sw.js', sw.replace(/tour-note-([0-9a-f]{12})/, 'tour-note-updated0001'));
    await page.evaluate(() => navigator.serviceWorker.getRegistration().then((r) => r.update()).then(() => {}));
    const reloaded = page.waitForEvent('load');
    await btn('저장 후 업데이트').click();
    await reloaded;
    await page.waitForFunction((n) => document.querySelectorAll('.nb').length === n, count);
    assert.ok((await page.evaluate(() => caches.keys())).includes('tour-note-updated0001'));
  } finally { writeFileSync('dist/sw.js', sw); }
});

await check('개요: PDF를 가져와도 자동 제목은 붙지 않고, 옛 자동 제목은 "개요 정리"로 지워진다', async () => {
  const d = await PDFDocument.create(); const f = await d.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= 8; i++) d.addPage([400, 500]).drawText(`Chapter line ${i}`, { x: 30, y: 400, size: 20, font: f });
  await importPdf(Buffer.from(await d.save()), 'outline-8.pdf');
  assert.equal(await page.evaluate(() => window.__tourNote.pages.every((p) => p.title === '')), true, '목차 없는 PDF는 제목 없음');
  await page.locator('.side-tabs').getByRole('tab', { name: '개요' }).click();
  assert.equal(await page.locator('.toc-row').count(), 0);
  // 옛 버전처럼 첫 줄 제목을 붙이고, 한 쪽에는 직접 이름을 붙인다
  await page.evaluate(() => window.__tourNote.pages.forEach((p, i) => { p.title = i === 2 ? '직접 붙인 이름' : p.pdfText.split('\n')[0]; }));
  await page.evaluate(() => window.__tourNote.stage.endInteraction());
  await more('개요 정리 (PDF 목차만 남기기)');
  await btn('정리', dialog()).click();
  await page.getByText('개요를 정리했습니다').waitFor();
  assert.deepEqual(await page.evaluate(() => window.__tourNote.pages.map((p) => p.title).filter(Boolean)), ['직접 붙인 이름']);
});

await check('성능: 300쪽 PDF 가져오기·탐색·썸네일 가상화', async () => {
  const pdf = await samplePdf(300);
  let t = Date.now(); await importPdf(pdf, 'perf-300.pdf'); metrics.import300_ms = Date.now() - t;
  t = Date.now(); await backgroundInk(); metrics.firstPage300_ms = Date.now() - t;
  const times = [];
  for (const n of [50, 150, 299, 2]) {
    t = Date.now();
    await page.locator('.page-label').click(); await dialog().locator('input').fill(String(n)); await btn('확인', dialog()).click();
    await backgroundInk(); times.push(Date.now() - t);
  }
  metrics.jump300_ms = times;
  metrics.thumbNodes = await page.locator('.thumb').count();
  assert.ok(metrics.thumbNodes < 15);
  metrics.heap_MB = Math.round(await page.evaluate(() => performance.memory.usedJSHeapSize / 1e6));
  await btn('필기').click();
  t = Date.now(); await penStroke([await at(100, 300), await at(500, 300)], { steps: 100 }); metrics.stroke100events_ms = Date.now() - t;
  t = Date.now(); await btn('검색').click(); await page.locator('.search-panel input').fill('page 277'); await page.locator('.hit').first().waitFor(); metrics.search300_ms = Date.now() - t;
  await btn('닫기', page.locator('.search-panel')).click();
});

if (process.env.REAL_PDF) await check('실제 자료: 가져오기·탐색·필기·검색·전체 출력', async () => {
  let t = Date.now(); await importPdf(process.env.REAL_PDF); metrics.real_import_ms = Date.now() - t;
  const s = await state(); metrics.real_pages = s.count;
  assert.ok(s.count > 1);
  const times = [];
  for (const n of (process.env.REAL_PAGES || '1,2,3').split(',').map(Number)) {
    t = Date.now();
    await page.locator('.page-label').click(); await dialog().locator('input').fill(String(n)); await btn('확인', dialog()).click();
    await backgroundInk().catch(() => {}); times.push(Date.now() - t);
    await sleep(500);
    await page.screenshot({ path: `${OUT}/real-p${n}.png` });
  }
  metrics.real_jump_ms = times;
  await btn('필기').click();
  await btn('빨강').click();
  await penStroke([await at(400, 700), await at(600, 760)]);
  await btn('검색').click(); await page.locator('.search-panel input').fill(process.env.REAL_QUERY || 'a');
  await page.locator('.hit').first().waitFor(); metrics.real_search_hits = await page.locator('.hit').count();
  await page.locator('.hit').first().click(); await btn('닫기', page.locator('.search-panel')).click();
  t = Date.now();
  const path = await download(async () => { await more('PDF 내보내기'); await btn(`전체 ${s.count}쪽`, dialog()).click(); });
  metrics.real_export_ms = Date.now() - t;
  metrics.real_export_MB = +(readFileSync(path).length / 1e6).toFixed(1);
  assert.equal((await PDFDocument.load(readFileSync(path))).getPageCount(), s.count);
  copyFileSync(path, join(OUT, 'real-export.pdf'));
  t = Date.now(); await download(async () => { await more('이 노트북 백업'); }); metrics.real_backup_ms = Date.now() - t;
});

await B.ctx.close();
server.kill(); server2.kill();
for (const d of profiles) rmSync(d, { recursive: true, force: true });
const failed = results.filter((r) => !r.ok).length;
writeFileSync(`${OUT}/e2e-results.json`, JSON.stringify({ date: new Date().toISOString(), view: `${VW}x${VH}@${DPR}`, results, metrics, errors }, null, 2));
console.log(`\n${results.length - failed}/${results.length} 통과`);
console.log('metrics', JSON.stringify(metrics));
console.log('console errors', errors.slice(0, 15));
process.exit(failed ? 1 : 0);
