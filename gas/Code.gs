/**
 * SSBNOTE 동기화 중계 (Google Apps Script 웹 앱)
 * - Drive의 "SSBNOTE_Sync" 폴더만 사용한다.
 * - 배포: 실행 사용자 "나", 액세스 권한 "모든 사용자". 접근 통제는 아래 비밀번호로 한다.
 * - 앱은 모든 요청을 POST(text/plain)로 보내며 비밀번호를 주소에 싣지 않는다.
 */
const API_SECRET = '여기에-16자-이상의-새-비밀번호';

const FOLDER_NAME = 'SSBNOTE_Sync';
const PDF_FOLDER_NAME = 'AI_PDF';
const PROTOCOL = 1;
const MAX_CHUNK = 4 * 1024 * 1024;
const MAX_BODY = 6 * 1024 * 1024;
const MAX_PARTS = 64; // 파일당 최대 256 MiB
const MAX_PDF_PARTS = 8; // AI 열람용 PDF 최대 32 MiB
const MAX_PDF_BYTES = MAX_PDF_PARTS * MAX_CHUNK;
const MAX_ASSETS = 500;
const MAX_NOTE_BYTES = 256 * 1024 * 1024;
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
    if (!e || !e.postData || typeof e.postData.contents !== 'string' || e.postData.contents.length > MAX_BODY) throw new Error('요청 크기가 너무 크거나 형식이 잘못되었습니다.');
    const req = JSON.parse(e.postData.contents);
    if (!req || typeof req !== 'object' || Array.isArray(req)) throw new Error('잘못된 요청입니다.');
    if (API_SECRET.indexOf('여기에') === 0 || API_SECRET.length < 16) return json_({ ok: false, error: '스크립트의 API_SECRET을 16자 이상으로 바꾼 뒤 다시 배포하세요.' });
    if (req.secret !== API_SECRET) return json_({ ok: false, error: '비밀번호가 일치하지 않습니다.' });
    const actions = { ping: ping_, list: list_, head: head_, has: has_, put: put_, get: get_, commit: commit_, commitPdf: commitPdf_ };
    if (!Object.prototype.hasOwnProperty.call(actions, req.action)) return json_({ ok: false, error: '알 수 없는 요청입니다.' });
    budget_();
    validateRequest_(req);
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
function pdfFolder_(folder) {
  const found = folder.getFoldersByName(PDF_FOLDER_NAME);
  return found.hasNext() ? found.next() : folder.createFolder(PDF_FOLDER_NAME);
}
function safe_(value) {
  const s = typeof value === 'string' ? value : '';
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(s)) throw new Error('잘못된 식별자입니다.');
  return s;
}
function part_(value) {
  const n = value;
  if (!(n >= 0 && n < MAX_PARTS && n === Math.floor(n))) throw new Error('잘못된 조각 번호입니다.');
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
  if (bytes.length > MAX_CHUNK) throw new Error('조각은 4 MiB 이하여야 합니다.');
  const old = file_(folder, name);
  if (old) {
    if (old.getSize() === bytes.length) return {};
    throw new Error('기존 파일 조각과 크기가 다릅니다. 기존 자료를 보호하기 위해 중단했습니다.');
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
    const next = JSON.parse(JSON.stringify(req.index));
    [next.state].concat(next.assets).forEach(function (blob) {
      for (let i = 0; i < blob.parts; i++) {
        const f = file_(folder, blobName_(blob.key, i));
        const expected = Math.min(MAX_CHUNK, blob.size - i * MAX_CHUNK);
        if (!f || f.getSize() !== expected) throw new Error('올린 조각의 개수 또는 크기가 맞지 않아 확정하지 않았습니다.');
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

/** 업로드된 임시 조각(p-<id>-*)을 합쳐 AI_PDF 폴더에 노트당 최신 PDF 1개만 유지한다. */
function commitPdf_(req) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const folder = syncFolder_();
    const chunkFiles = [];
    for (let i = 0; i < req.parts; i++) {
      const f = file_(folder, blobName_(req.key, i));
      const expected = Math.min(MAX_CHUNK, req.size - i * MAX_CHUNK);
      if (!f || f.getSize() !== expected) throw new Error('올린 PDF 조각의 개수 또는 크기가 맞지 않습니다.');
      chunkFiles.push(f);
    }
    let bytes;
    if (chunkFiles.length === 1) {
      bytes = chunkFiles[0].getBlob().getBytes();
    } else {
      const arrays = chunkFiles.map(function (f) { return f.getBlob().getBytes(); });
      bytes = Array.isArray(arrays[0]) ? [].concat.apply([], arrays) : Buffer.concat(arrays);
    }
    const clean = (req.name || 'ssbnote').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').trim().slice(0, 80) || 'ssbnote';
    const suffix = ' (' + safe_(req.id) + ').pdf';
    const fileName = clean + suffix;
    const outFolder = pdfFolder_(folder);
    const it = outFolder.getFiles();
    while (it.hasNext()) {
      const prev = it.next();
      const pn = prev.getName();
      if (pn.length >= suffix.length && pn.slice(pn.length - suffix.length) === suffix) prev.setTrashed(true);
    }
    outFolder.createFile(Utilities.newBlob(bytes, 'application/pdf', fileName));
    chunkFiles.forEach(function (f) { f.setTrashed(true); });
    return { fileName: fileName, size: req.size };
  } finally {
    lock.releaseLock();
  }
}

/** 인증 후의 전체 요청량만 제한한다. IP별 방어/공개 URL DoS 방어는 아니다.
 * Cache는 최선 노력이며 Google 실행 쿼터 자체를 보호하지 못한다. */
function budget_() {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const cache = CacheService.getScriptCache();
    const key = 'ssbnote-budget-' + Math.floor(Date.now() / 600000);
    const count = Number(cache.get(key) || 0);
    if (count >= 1200) throw new Error('요청이 많습니다. 최대 10분 후 다시 시도하세요.');
    cache.put(key, String(count + 1), 600);
  } finally { lock.releaseLock(); }
}
function integer_(x, min, max) {
  if (!Number.isSafeInteger(x) || x < min || x > max) throw new Error('잘못된 숫자입니다.');
}
function reference_(ref) {
  if (!ref || typeof ref !== 'object') throw new Error('파일 정보가 없습니다.');
  safe_(ref.key);
  integer_(ref.size, 0, MAX_NOTE_BYTES);
  integer_(ref.parts, 1, MAX_PARTS);
  integer_(ref.crc, 0, 4294967295);
  if (ref.parts !== Math.max(1, Math.ceil(ref.size / MAX_CHUNK))) throw new Error('파일 조각 수가 맞지 않습니다.');
}
function validateRequest_(r) {
  if (['head', 'commit', 'commitPdf'].indexOf(r.action) >= 0) safe_(r.id);
  if (r.action === 'get' || r.action === 'put') { safe_(r.key); part_(r.part); }
  if (r.action === 'put') {
    if (typeof r.data !== 'string' || r.data.length > 4 * Math.ceil(MAX_CHUNK / 3) ||
        r.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(r.data))
      throw new Error('잘못되었거나 너무 큰 파일 조각입니다.');
  }
  if (r.action === 'has') {
    if (!Array.isArray(r.parts) || r.parts.length > MAX_PARTS) throw new Error('조각 조회는 64개 이하여야 합니다.');
    r.parts.forEach(function (p) { safe_(p.key); part_(p.part); integer_(p.size, 0, MAX_CHUNK); });
  }
  if (r.action === 'commit') {
    integer_(r.baseRev, 0, Number.MAX_SAFE_INTEGER - 1);
    const x = r.index;
    if (!x || typeof x !== 'object' || typeof x.name !== 'string' || x.name.length > 500 ||
        typeof x.contentHash !== 'string' || x.contentHash.length > 200 ||
        !Array.isArray(x.assets) || x.assets.length > MAX_ASSETS) throw new Error('노트 정보가 잘못되었습니다.');
    integer_(x.pages, 0, 10000);
    integer_(x.schemaVersion, 1, 1000);
    reference_(x.state);
    if (x.state.key.indexOf('s-' + r.id + '-') !== 0) throw new Error('다른 노트의 상태 파일은 사용할 수 없습니다.');
    let total = x.state.size;
    const seen = {};
    x.assets.forEach(function (a) {
      reference_(a); safe_(a.id);
      if (a.key.indexOf('a-' + a.id + '-') !== 0 || seen[a.id]) throw new Error('자산 정보가 잘못되었습니다.');
      seen[a.id] = true;
      if (typeof a.name !== 'string' || a.name.length > 1000 || typeof a.mime !== 'string' || a.mime.length > 200) throw new Error('자산 이름이 잘못되었습니다.');
      total += a.size;
    });
    if (total > MAX_NOTE_BYTES) throw new Error('노트당 동기화 자료는 256 MiB 이하여야 합니다.');
  }
  if (r.action === 'commitPdf') {
    safe_(r.key);
    if (r.key.indexOf('p-' + r.id + '-') !== 0) throw new Error('다른 노트의 PDF 조각은 사용할 수 없습니다.');
    integer_(r.size, 1, MAX_PDF_BYTES);
    integer_(r.parts, 1, MAX_PDF_PARTS);
    if (r.parts !== Math.ceil(r.size / MAX_CHUNK)) throw new Error('PDF 조각 수가 맞지 않습니다.');
    if (typeof r.name !== 'string' || r.name.length > 200) throw new Error('PDF 이름이 잘못되었습니다.');
  }
}
