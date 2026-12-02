// 동기화 창 화면 확인용(가짜 Drive). node e2e/sync-shot.mjs
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';
import { createFakeDrive } from '../tests/fake-drive.mjs';
const server = spawn(process.execPath, ['scripts/serve.mjs', '4183'], { stdio: 'ignore' });
const url = 'http://localhost:4183/';
for (let i = 0; i < 60; i++) { try { await fetch(url); break; } catch { await new Promise((r) => setTimeout(r, 200)); } }
const drive = createFakeDrive('shot-secret-0123456789');
const browser = await chromium.launch({ channel: 'msedge', headless: true });
try {
  const ctx = await browser.newContext({ viewport: { width: 900, height: 700 } });
  await ctx.route('https://script.google.com/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: drive.post(route.request().postData()) }));
  const page = await ctx.newPage();
  await page.goto(url);
  for (const name of ['CES 2027', '테스트']) {
    await page.getByRole('button', { name: '+ 새 노트북', exact: true }).click();
    await page.locator('dialog input[type=text]').fill(name);
    await page.getByRole('button', { name: '만들기', exact: true }).click();
    await page.locator('.stage').waitFor();
    await page.goto(url + '#/');
  }
  await page.getByRole('button', { name: 'Drive 동기화' }).click();
  await page.locator('dialog input[type=url]').fill('https://script.google.com/macros/s/TEST/exec');
  await page.locator('dialog input[type=password]').fill('shot-secret-0123456789');
  await page.getByRole('button', { name: '연결 확인 후 저장' }).click();
  await page.locator('.sync-row').first().waitFor();
  await page.locator('.sync-row', { hasText: '테스트' }).getByRole('button', { name: '동기화' }).click();
  await page.getByText('동기화했습니다.').waitFor();
  await page.getByRole('button', { name: 'Drive 동기화' }).click();
  await page.locator('.sync-row').first().waitFor();
  await page.screenshot({ path: 'test-output/shot-sync.png' });
} finally { await browser.close(); server.kill(); }
