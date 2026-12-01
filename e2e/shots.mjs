// 출력 PDF와 화면을 눈으로 검수하기 위한 스크린샷 도구. npm run build 후 node e2e/shots.mjs
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';

const server = spawn(process.execPath, ['scripts/serve.mjs', '4181'], { stdio: 'ignore' });
const url = 'http://localhost:4181/';
for (let i = 0; i < 60; i++) { try { await fetch(url); break; } catch { await new Promise((r) => setTimeout(r, 200)); } }
const browser = await chromium.launch({ channel: 'msedge', headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
  page.on('pageerror', (e) => console.log('pageerror', e.message));
  await page.goto(url);
  const importFile = async (path) => {
    await page.goto(url + '#/');
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'PDF 가져오기', exact: true }).click();
    await (await chooser).setFiles(path);
    await page.locator('.stage').waitFor({ timeout: 60000 });
    await page.waitForTimeout(1500);
  };
  const go = async (n) => {
    await page.locator('.page-label').click();
    await page.locator('dialog input').fill(String(n));
    await page.getByRole('button', { name: '확인', exact: true }).click();
    await page.waitForTimeout(1200);
  };
  await importFile('test-output/export-sample.pdf');
  await page.screenshot({ path: 'test-output/shot-export1.png' });
  await go(2);
  await page.screenshot({ path: 'test-output/shot-export2.png' });
  if (process.argv[2]) {
    await importFile(process.argv[2]);
    for (const n of (process.argv[3] ?? '1').split(',')) { await go(Number(n)); await page.screenshot({ path: `test-output/shot-real-export-${n}.png` }); }
  }
  // 8인치 세로 화면
  await page.setViewportSize({ width: 600, height: 960 });
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.waitForTimeout(1500);
  await page.screenshot({ path: 'test-output/shot-small.png' });
  await page.goto(url + '#/');
  await page.waitForTimeout(500);
  await page.screenshot({ path: 'test-output/shot-library.png' });
} finally { await browser.close(); server.kill(); }
