// 개요 탭 화면 확인용. node e2e/outline-shot.mjs <pdf 경로>  (결과는 test-output/ 에만 저장)
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';
const server = spawn(process.execPath, ['scripts/serve.mjs', '4182'], { stdio: 'ignore' });
const url = 'http://localhost:4182/';
for (let i = 0; i < 60; i++) { try { await fetch(url); break; } catch { await new Promise((r) => setTimeout(r, 200)); } }
const browser = await chromium.launch({ channel: 'msedge', headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1024, height: 900 } });
  await page.goto(url);
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'PDF 가져오기', exact: true }).click();
  await (await chooser).setFiles(process.argv[2]);
  await page.locator('.stage').waitFor({ timeout: 120000 });
  await page.waitForTimeout(2500);
  await page.locator('.side-tabs').getByRole('tab', { name: '개요' }).click();
  await page.waitForTimeout(500);
  await page.screenshot({ path: 'test-output/shot-outline.png' });
} finally { await browser.close(); server.kill(); }
