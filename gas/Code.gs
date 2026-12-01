/**
 * SSBNOTE 동기화 중계 (Google Apps Script 웹 앱)
 * - Drive의 "SSBNOTE_Sync" 폴더만 사용한다.
 * - 배포: 실행 사용자 "나", 액세스 권한 "모든 사용자". 접근 통제는 아래 비밀번호로 한다.
 * - 앱은 모든 요청을 POST(text/plain)로 보내며 비밀번호를 주소에 싣지 않는다.
 */
const API_SECRET = '여기에-16자-이상의-새-비밀번호';

const FOLDER_NAME = 'SSBNOTE_Sync';
const PROTOCOL = 1;
const KEEP_STATES = 5; // 노트북별로 보관하는 이전 상태 수

/** 처음 한 번 편집기에서 실행해 Drive 권한을 승인한다. */
function authorizePermissions() {
  syncFolder_();
}

function doGet() {
  return json_({ ok: false, error: 'SSBNOTE 앱에서 POST로 사용하세요.' });
}

function doPost(e) {
  try {
    const req = JSON.parse(e.postData.contents);
    if (API_SECRET.indexOf('여기에') === 0 || API_SECRET.length < 16) return json_({ ok: false, error: '스크립트의 API_SECRET을 16자 이상으로 바꾼 뒤 다시 배포하세요.' });
    if (req.secret !== API_SECRET) return json_({ ok: false, error: '비밀번호가 일치하지 않습니다.' });
    const actions = { ping: ping_, list: list_, head: head_, has: has_, put: put_, get: get_, commit: commit_ };
    if (!actions.hasOwnProperty(req.action)) return json_({ ok: false, error: '알 수 없는 요청입니다.' });
    const result = actions[req.action](req);
    result.ok = true;
    return json_(result);
  } catch (err) {
    return json_({ ok: false, error: String((err && err.message) || err) });
  }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
function syncFolder_() {
  const found = DriveApp.getRootFolder().getFoldersByName(FOLDER_NAME);
  return found.hasNext() ? found.next() : DriveApp.getRootFolder().createFolder(FOLDER_NAME);
}
function safe_(value) {
  const s = String(value);
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(s)) throw new Error('잘못된 식별자입니다.');
  return s;
}
function part_(value) {
  const n = Number(value);
  if (!(n >= 0 && n < 10000 && n === Math.floor(n))) throw new Error('잘못된 조각 번호입니다.');
  return n;
}
function file_(folder, name) {
  const it = folder.getFilesByName(name);
  return it.hasNext() ? it.next() : null;
}
const blobName_ = (key, part) => 'blob-' + safe_(key) + '-' + part_(part) + '.bin';
const indexName_ = (id) => 'notebook-' + safe_(id) + '.json';
function readIndex_(folder, id) {
  const f = file_(folder, indexName_(id));
  return f ? JSON.parse(f.getBlob().getDataAsString('UTF-8')) : null;
}

function ping_() {
  syncFolder_();
  return { protocol: PROTOCOL };
}
function list_() {
  const it = syncFolder_().getFiles();
  const notebooks = [];
  while (it.hasNext()) {
    const f = it.next();
    if (!/^notebook-.*\.json$/.test(f.getName())) continue;
    const x = JSON.parse(f.getBlob().getDataAsString('UTF-8'));
    notebooks.push({ id: x.id, name: x.name, rev: x.rev, pages: x.pages, updatedAt: x.updatedAt });
  }
  return { notebooks: notebooks };
}
function head_(req) {
  return { index: readIndex_(syncFolder_(), req.id) };
}
/** parts: [{key, part, size}] 중 Drive에 없거나 크기가 다른 것 */
function has_(req) {
  const folder = syncFolder_();
  return {
    missing: req.parts.filter(function (p) {
      const f = file_(folder, blobName_(p.key, p.part));
      return !f || f.getSize() !== p.size;
    }),
  };
}
function put_(req) {
  const folder = syncFolder_();
  const name = blobName_(req.key, req.part);
  const bytes = Utilities.base64Decode(req.data);
  const old = file_(folder, name);
  if (old) {
    if (old.getSize() === bytes.length) return {};
    old.setTrashed(true);
  }
  folder.createFile(Utilities.newBlob(bytes, 'application/octet-stream', name));
  return {};
}
function get_(req) {
  const f = file_(syncFolder_(), blobName_(req.key, req.part));
  if (!f) throw new Error('Drive에 파일 조각이 없습니다. 보낸 기기에서 다시 보내 주세요.');
  return { data: Utilities.base64Encode(f.getBlob().getBytes()) };
}
/** baseRev가 현재 값과 같을 때만 새 상태를 확정한다(다른 기기의 내용을 덮어쓰지 않는다). */
function commit_(req) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const folder = syncFolder_();
    const current = readIndex_(folder, req.id);
    if ((current ? current.rev : 0) !== req.baseRev) return { conflict: true };
    const next = req.index;
    [next.state].concat(next.assets).forEach(function (blob) {
      for (let i = 0; i < blob.parts; i++) {
        if (!file_(folder, blobName_(blob.key, i))) throw new Error('올리지 않은 조각이 있어 확정하지 않았습니다.');
      }
    });
    next.id = safe_(req.id);
    next.rev = req.baseRev + 1;
    next.updatedAt = new Date().toISOString();
    next.history = (current ? [current.state].concat(current.history || []) : []).filter(function (s) { return s.key !== next.state.key; });
    const expired = next.history.splice(KEEP_STATES);
    const body = JSON.stringify(next);
    const old = file_(folder, indexName_(req.id));
    if (old) old.setContent(body);
    else folder.createFile(indexName_(req.id), body, 'application/json');
    expired.forEach(function (s) {
      for (let i = 0; i < s.parts; i++) {
        const f = file_(folder, blobName_(s.key, i));
        if (f) f.setTrashed(true);
      }
    });
    return { rev: next.rev };
  } finally {
    lock.releaseLock();
  }
}
