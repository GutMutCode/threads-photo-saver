importScripts('common.js');

const MENU_ID = 'tps-save';
const RECORDS_KEY = 'tpsRecords';

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: 'Threads 사진·동영상 저장',
      contexts: ['page', 'image', 'video', 'link'],
      documentUrlPatterns: [
        'https://www.threads.com/*',
        'https://threads.com/*',
        'https://www.threads.net/*',
        'https://threads.net/*',
      ],
    });
  });
});

const errorText = (err) => String(err && err.message ? err.message : err);

// 코멘트 기록은 확장 프로그램 저장소에 쌓아 두고, 저장할 때마다 기록 파일 전체를 다시 쓴다.
// (확장 프로그램은 다운로드 폴더의 파일에 이어 쓸 수 없기 때문)
let queue = Promise.resolve();
function addRecord(record) {
  const task = queue.then(async () => {
    const stored = await chrome.storage.local.get(RECORDS_KEY);
    const old = Array.isArray(stored[RECORDS_KEY]) ? stored[RECORDS_KEY] : [];
    // 같은 파일을 다시 저장하면 코멘트를 새것으로 바꾼다.
    const records = [record, ...old.filter((r) => r.file !== record.file)];
    await chrome.storage.local.set({ [RECORDS_KEY]: records });
    await chrome.downloads.download({
      url: 'data:text/markdown;charset=utf-8;base64,' + TPS.toBase64(TPS.buildNotesMarkdown(records)),
      filename: TPS.inFolder(TPS.NOTES_FILE),
      conflictAction: 'overwrite',
      saveAs: false,
    });
  });
  queue = task.catch(() => {});
  return task;
}

// 게시물 정보에서 파일 이름에 쓸 값만 골라낸다.
function cleanMeta(meta) {
  const text = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
  if (!meta || typeof meta !== 'object') return null;
  const code = text(meta.code);
  return code ? { handle: text(meta.handle), code, index: text(meta.index) } : null;
}

// 무엇을 어떤 이름으로 받을지 정한다.
function resolveTarget(req) {
  const kind = req.kind === 'video' ? 'video' : 'photo';
  if (!TPS.isMediaUrl(req.url)) {
    return {
      error:
        kind === 'video'
          ? '동영상 주소를 찾지 못했습니다. 페이지를 새로고침한 뒤 다시 시도하세요.'
          : 'Threads 사진 주소가 아닙니다.',
    };
  }
  const target = { id: TPS.mediaId(req.url), ext: TPS.extOf(req.url, kind) };
  return { kind, url: req.url, file: TPS.fileName(target, req.meta) };
}

// ---- 고화질 동영상 ----
// 고화질(1080p)은 영상 파일과 소리 파일이 따로 온다. 화면에 보이지 않는 문서(offscreen.html)가
// 둘을 받아 MP4 하나로 합쳐 blob: 주소로 넘겨주면, 그 주소를 내려받는다.
const HD_TIMEOUT = 3 * 60 * 1000;
const hdTabs = new Map(); // 작업 번호 -> 진행 상황을 알려 줄 탭
let offscreenReady = null;

function withTimeout(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} 시간이 너무 오래 걸립니다`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  if (!offscreenReady) {
    offscreenReady = chrome.offscreen
      .createDocument({
        url: 'offscreen.html',
        reasons: ['BLOBS'],
        justification: '따로 온 영상과 소리를 MP4 하나로 합쳐 내려받을 수 있게 만든다.',
      })
      .finally(() => {
        offscreenReady = null;
      });
  }
  await offscreenReady;
}

// 내려받기가 끝날 때까지 기다린다.
function waitDownload(id) {
  return new Promise((resolve, reject) => {
    const done = (fn, value) => {
      chrome.downloads.onChanged.removeListener(onChanged);
      fn(value);
    };
    const check = (state, error) => {
      if (state === 'complete') done(resolve);
      else if (state === 'interrupted') done(reject, new Error('내려받기가 중단됐습니다' + (error ? ` (${error})` : '')));
    };
    const onChanged = (delta) => {
      if (delta.id === id && delta.state) check(delta.state.current, delta.error && delta.error.current);
    };
    chrome.downloads.onChanged.addListener(onChanged);
    // 이미 끝났을 수도 있다.
    chrome.downloads.search({ id }).then((list) => list[0] && check(list[0].state, list[0].error));
  });
}

// 합친 파일을 메모리에서 치우고, 남은 일이 없으면 보이지 않는 문서를 닫는다.
async function releaseBlob(url) {
  try {
    const left = await chrome.runtime.sendMessage({ target: 'tps-offscreen', type: 'tps-revoke', url });
    if (left && !left.live && !left.active && !hdTabs.size) await chrome.offscreen.closeDocument();
  } catch {}
}

// 고화질로 저장한다. 실패하면 오류를 던지고, 부른 쪽에서 한 파일짜리로 받는다.
async function saveHd(hd, filename, job, tabId) {
  if (hd.bytes > TPS.HIGH_QUALITY_MAX_BYTES) throw new Error('파일이 너무 큽니다');
  hdTabs.set(job, tabId);
  let blobUrl = '';
  try {
    await ensureOffscreen();
    const made = await withTimeout(
      chrome.runtime.sendMessage({
        target: 'tps-offscreen',
        type: 'tps-mux',
        job,
        video: hd.video,
        audio: hd.audio,
        bytes: hd.bytes,
      }),
      HD_TIMEOUT,
      '고화질 받기',
    );
    if (!made || !made.ok) throw new Error((made && made.error) || '합치기 실패');
    blobUrl = made.url;
    const id = await chrome.downloads.download({ url: blobUrl, filename, conflictAction: 'overwrite', saveAs: false });
    await withTimeout(waitDownload(id), 60 * 1000, '파일 쓰기');
    return { id, w: made.info.video.width, h: made.info.video.height, size: made.size };
  } finally {
    hdTabs.delete(job);
    releaseBlob(blobUrl); // 실패했을 때도 불러서, 남은 일이 없으면 보이지 않는 문서를 닫는다.
  }
}

// 받는 동안의 진행 상황을 저장 버튼이 있는 탭으로 전한다.
chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.type !== 'tps-progress') return;
  const tabId = hdTabs.get(msg.job);
  if (tabId !== undefined && tabId !== null) {
    chrome.tabs.sendMessage(tabId, { type: 'tps-progress', job: msg.job, loaded: msg.loaded, total: msg.total }).catch(() => {});
  }
});

async function download(req, tabId) {
  req = { ...req, meta: cleanMeta(req.meta) };
  const target = resolveTarget(req);
  if (target.error) return { ok: false, error: target.error };

  let id;
  let video = null; // 동영상을 어떤 화질로 저장했는지 (버튼 옆에 알려 준다)
  const hd = target.kind === 'video' ? TPS.cleanHd(req.hd) : null;
  if (hd) {
    try {
      const saved = await saveHd(hd, TPS.inFolder(target.file), String(req.job || Date.now()), tabId);
      id = saved.id;
      video = { hd: true, w: saved.w, h: saved.h };
    } catch (err) {
      // 고화질을 받지 못하면 아래에서 한 파일짜리로 받는다.
      video = { hd: false, reason: errorText(err) };
    }
  } else if (target.kind === 'video') {
    video = { hd: false, reason: '' };
  }

  if (id === undefined) {
    try {
      id = await chrome.downloads.download({
        url: target.url,
        filename: TPS.inFolder(target.file),
        // 같은 파일은 같은 이름으로 덮어쓴다. 기록 파일의 링크가 어긋나지 않게 하기 위함.
        conflictAction: 'overwrite',
        saveAs: false,
      });
    } catch (err) {
      return { ok: false, error: errorText(err) };
    }
  }

  const text = typeof req.note === 'string' ? req.note.trim() : '';
  if (text) {
    try {
      await addRecord({
        file: target.file,
        kind: target.kind,
        note: text,
        handle: (req.meta && req.meta.handle) || '',
        code: (req.meta && req.meta.code) || '',
        savedAt: Date.now(),
      });
    } catch (err) {
      return { ok: false, error: '파일은 저장했지만 코멘트를 기록하지 못했습니다: ' + errorText(err) };
    }
  }
  return { ok: true, id, file: target.file, video };
}

// 사진·동영상 위의 저장 버튼
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'tps-download') return;
  const tabId = sender && sender.tab ? sender.tab.id : null;
  download({ kind: msg.kind, url: msg.url, hd: msg.hd, job: msg.job, meta: msg.meta, note: msg.note }, tabId).then(sendResponse);
  return true; // 비동기 응답
});

// 우클릭 메뉴 (코멘트 없이 바로 저장). 우클릭한 자리의 사진·동영상은 content script가 기억하고 있다.
async function onMenuClicked(info, tab) {
  if (info.menuItemId !== MENU_ID || !tab || tab.id === undefined) return null;
  let payload = null;
  try {
    const res = await chrome.tabs.sendMessage(tab.id, { type: 'tps-last-context' });
    payload = res && res.payload ? res.payload : null;
  } catch {
    // content script가 없는 탭 (확장 프로그램을 새로고침한 뒤 페이지를 새로고침하지 않은 경우 등)
  }
  if (!payload) return null;
  return download({ kind: payload.kind, url: payload.url, hd: payload.hd, meta: payload.meta, note: '' }, tab.id);
}
chrome.contextMenus.onClicked.addListener(onMenuClicked);
