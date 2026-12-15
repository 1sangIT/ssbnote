import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDrive } from './fake-drive.mjs';

const secret = 'test-secret-0123456789';
const setup = () => {
  const drive = createFakeDrive(secret);
  return { drive, call: (action, payload = {}) => JSON.parse(drive.post(JSON.stringify({ ...payload, action, secret }))) };
};
const index = () => ({ name: '시험 노트', pages: 1, schemaVersion: 1, contentHash: 'hash',
  state: { key: 's-note-123-1', parts: 1, size: 1, crc: 1 }, assets: [] });

test('비밀번호가 틀린 요청은 Drive를 만들거나 읽지 않는다', () => {
  const { drive } = setup();
  for (let i = 0; i < 1250; i++) assert.equal(JSON.parse(drive.post(JSON.stringify({ action: 'ping', secret: 'wrong' }))).ok, false);
  assert.deepEqual(drive.names(), []);
  assert.equal(JSON.parse(drive.post(JSON.stringify({ action: 'ping', secret }))).ok, true);
});
test('인증·허용 액션·요청 형태·경로 검증', () => {
  const { drive, call } = setup();
  for (const action of ['__proto__', 'constructor', 'hasOwnProperty', 'unknown']) assert.equal(call(action).ok, false);
  for (const data of ['null', '[]', 'oops', 'x'.repeat(6 * 1024 * 1024 + 1)]) assert.equal(JSON.parse(drive.post(data)).ok, false);
  assert.equal(call('head', { id: '../escape' }).ok, false);
  assert.equal(call('get', { key: 'a-safe', part: '0' }).ok, false);
  assert.equal(call('ping').protocol, 1);
});
test('업로드 크기·base64·조각 목록 제한', () => {
  const { call } = setup();
  assert.equal(call('put', { key: 's-note-123-1', part: 0, data: '!!' }).ok, false);
  assert.equal(call('put', { key: 's-note-123-1', part: 64, data: 'eA==' }).ok, false);
  assert.equal(call('put', { key: 's-note-123-1', part: 0, data: Buffer.alloc(4 * 1024 * 1024 + 1).toString('base64') }).ok, false);
  assert.equal(call('has', { parts: new Array(65).fill({ key: 'x', part: 0, size: 0 }) }).ok, false);
  assert.equal(call('has', { parts: [{ key: 'x', part: 0, size: -1 }] }).ok, false);
});
test('정상적인 4 MiB 조각을 업로드하고 그대로 받는다', () => {
  const { call } = setup();
  const data = Buffer.alloc(4 * 1024 * 1024, 123).toString('base64');
  assert.equal(call('put', { key: 'a-large-1', part: 0, data }).ok, true);
  assert.equal(call('get', { key: 'a-large-1', part: 0 }).data, data);
});
test('보내기·받기·중복 업로드·충돌 보호가 유지된다', () => {
  const { call } = setup();
  const part = { key: 's-note-123-1', part: 0, data: 'eA==' };
  assert.equal(call('put', part).ok, true);
  assert.equal(call('put', part).ok, true);
  assert.equal(call('get', part).data, 'eA==');
  assert.equal(call('commit', { id: 'note', baseRev: 0, index: index() }).rev, 1);
  assert.equal(call('commit', { id: 'note', baseRev: 0, index: index() }).conflict, true);
  assert.equal(call('list').notebooks[0].name, '시험 노트');
  assert.equal(call('head', { id: 'note' }).index.rev, 1);
  assert.equal(call('put', { ...part, data: 'eHg=' }).ok, false);
  assert.equal(call('get', part).data, 'eA==');
});
test('누락/불일치 조각·다른 노트 참조·잘못된 인덱스를 확정하지 않는다', () => {
  const { call } = setup();
  assert.equal(call('commit', { id: 'note', baseRev: 0, index: index() }).ok, false);
  call('put', { key: 's-note-123-1', part: 0, data: 'eHg=' });
  assert.equal(call('commit', { id: 'note', baseRev: 0, index: index() }).ok, false);
  assert.equal(call('commit', { id: 'other', baseRev: 0, index: index() }).ok, false);
  for (const patch of [{ assets: {} }, { pages: -1 }, { name: 'x'.repeat(501) }, { state: { ...index().state, parts: 0 } }])
    assert.equal(call('commit', { id: 'note', baseRev: 0, index: { ...index(), ...patch } }).ok, false);
  assert.equal(call('head', { id: 'note' }).index, null);
});
test('현재 상태 + 이전 상태 5개를 유지한다', () => {
  const { drive, call } = setup();
  for (let i = 0; i < 9; i++) {
    const x = index(); x.state.key = `s-note-${i}-1`;
    assert.equal(call('put', { key: x.state.key, part: 0, data: 'eA==' }).ok, true);
    assert.equal(call('commit', { id: 'note', baseRev: i, index: x }).rev, i + 1);
  }
  assert.equal(drive.names().filter(n => n.startsWith('blob-s-')).length, 6);
});
test('인증 후 요청 예산을 넘으면 차단한다 (best effort)', () => {
  const { call } = setup();
  for (let i = 0; i < 1200; i++) assert.equal(call('ping').ok, true);
  assert.equal(call('ping').ok, false);
});
test('AI 열람용 PDF는 AI_PDF 폴더에 노트당 최신 1개만 유지하고 임시 조각을 지운다', () => {
  const { drive, call } = setup();
  const pdf1 = Buffer.from('%PDF-1.7 first').toString('base64');
  assert.equal(call('put', { key: 'p-note1-1', part: 0, data: pdf1 }).ok, true);
  // 다른 노트 키 거부
  assert.equal(call('commitPdf', { id: 'other', name: '메모', key: 'p-note1-1', parts: 1, size: 14 }).ok, false);
  // 정상 저장
  const r1 = call('commitPdf', { id: 'note1', name: '회의/노트', key: 'p-note1-1', parts: 1, size: 14 });
  assert.equal(r1.ok, true);
  assert.deepEqual(drive.pdfNames(), ['회의_노트 (note1).pdf']);
  assert.deepEqual(drive.names().filter((n) => n.startsWith('blob-p-')), []);
  // 이름 바뀐 뒤 재업로드 시 이전 PDF 덮어쓰기(휴지통)
  const pdf2 = Buffer.from('%PDF-1.7 second').toString('base64');
  assert.equal(call('put', { key: 'p-note1-2', part: 0, data: pdf2 }).ok, true);
  assert.equal(call('commitPdf', { id: 'note1', name: '수정된 노트', key: 'p-note1-2', parts: 1, size: 15 }).ok, true);
  assert.deepEqual(drive.pdfNames(), ['수정된 노트 (note1).pdf']);
});
