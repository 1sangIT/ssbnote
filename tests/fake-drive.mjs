// 실제 gas/Code.gs를 메모리 속 가짜 DriveApp 위에서 실행한다(테스트 전용).
import { readFileSync } from 'node:fs';

export function createFakeDrive(secret) {
  const files = [];
  const cache = new Map();
  const iterator = (list) => { let i = 0; return { hasNext: () => i < list.length, next: () => list[i++] }; };
  const makeFile = (name, bytes) => ({
    trashed: false,
    getName: () => name,
    getSize: () => bytes.length,
    getBlob: () => ({ getBytes: () => bytes, getDataAsString: () => bytes.toString('utf8') }),
    setContent(text) { bytes = Buffer.from(text, 'utf8'); },
    setTrashed(v) { this.trashed = v; },
  });
  const makeFolder = (list) => {
    const subs = new Map();
    return {
      getFilesByName: (name) => iterator(list.filter((f) => !f.trashed && f.getName() === name)),
      getFiles: () => iterator(list.filter((f) => !f.trashed)),
      getFoldersByName: (name) => iterator(subs.has(name) ? [subs.get(name)] : []),
      createFolder: (name) => {
        const subFiles = [];
        const sub = makeFolder(subFiles);
        sub._files = subFiles;
        subs.set(name, sub);
        return sub;
      },
      createFile(a, content) {
        const f = typeof a === 'string' ? makeFile(a, Buffer.from(content, 'utf8')) : makeFile(a.name, a.bytes);
        list.push(f);
        return f;
      },
      _subs: subs,
    };
  };
  const folder = makeFolder(files);
  let created = false;
  const globals = {
    CacheService: { getScriptCache: () => ({ get: key => cache.get(key), put: (key, value) => cache.set(key, value) }) },
    DriveApp: { getRootFolder: () => ({ getFoldersByName: () => iterator(created ? [folder] : []), createFolder: () => { created = true; return folder; } }) },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: (text) => ({ setMimeType: () => text }) },
    Utilities: {
      base64Decode: (s) => Buffer.from(s, 'base64'),
      base64Encode: (b) => b.toString('base64'),
      newBlob: (bytes, _type, name) => ({ bytes, name }),
    },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
  };
  const source = readFileSync(new URL('../gas/Code.gs', import.meta.url), 'utf8').replace(/const API_SECRET = '[^']*';/, `const API_SECRET = ${JSON.stringify(secret)};`);
  const doPost = new Function(...Object.keys(globals), `${source}\nreturn doPost;`)(...Object.values(globals));
  return {
    files,
    names: () => files.filter((f) => !f.trashed).map((f) => f.getName()),
    pdfNames: () => (folder._subs.get('AI_PDF')?._files ?? []).filter((f) => !f.trashed).map((f) => f.getName()),
    post: (contents) => doPost({ postData: { contents } }),
  };
}
