// 바탕 화면 아이콘이 실행하는 파일: 서버가 없으면 숨겨서 켜고, 브라우저를 앱 창으로 연다.
//   node scripts/launch.mjs "<Edge 또는 Chrome 실행 파일>"
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PORT = 4173;
const URL_ = `http://localhost:${PORT}/`;
const browser = process.argv[2];

async function running() {
  try { return (await (await fetch(URL_, { signal: AbortSignal.timeout(800) })).text()).includes('<title>SSBNOTE</title>'); }
  catch { return false; }
}
if (!(await running())) {
  spawn(process.execPath, [fileURLToPath(new URL('serve.mjs', import.meta.url)), String(PORT)], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  for (let i = 0; i < 40 && !(await running()); i++) await new Promise((r) => setTimeout(r, 200));
}
// 서버를 켜지 못해도 설치 후 캐시된 앱은 열릴 수 있으므로 창은 띄운다
spawn(browser, [`--app=${URL_}`], { detached: true, stdio: 'ignore' }).unref();
