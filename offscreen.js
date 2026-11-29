// 화면에 보이지 않는 문서(offscreen document)에서 실행된다.
// 고화질 동영상의 영상 파일과 소리 파일을 받아 MP4 하나로 합치고, 그 결과를 내려받을 수 있는 주소(blob:)로 만든다.
// service worker에서는 blob: 주소를 만들 수 없어서 이 문서가 필요하다.
(() => {
  const REVOKE_AFTER = 5 * 60 * 1000; // 치우라는 말이 오지 않아도 이 시간이 지나면 합친 파일을 메모리에서 치운다.
  const live = new Map(); // blob: 주소 -> 치우기 타이머
  let active = 0; // 합치는 중인 작업 수

  const errorText = (err) => String(err && err.message ? err.message : err);

  // 파일 하나를 받는다. 받는 동안 진행 상황을 알린다.
  async function get(url, onChunk) {
    if (!TPS.isMediaUrl(url)) throw new Error('Threads 미디어 주소가 아닙니다');
    const res = await fetch(url, { credentials: 'omit' });
    if (!res.ok) throw new Error(`받기 실패 (HTTP ${res.status})`);
    const total = Number(res.headers.get('content-length')) || 0;
    const reader = res.body.getReader();
    const chunks = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.length;
      onChunk(value.length);
    }
    if (total && loaded !== total) throw new Error('파일을 끝까지 받지 못했습니다');
    const out = new Uint8Array(loaded);
    let at = 0;
    for (const c of chunks) {
      out.set(c, at);
      at += c.length;
    }
    return out;
  }

  function revoke(url) {
    if (!live.has(url)) return;
    clearTimeout(live.get(url));
    live.delete(url);
    URL.revokeObjectURL(url);
  }

  async function run(msg) {
    active++;
    try {
      // 받는 동안 1초에 한 번쯤 진행 상황을 보낸다. (service worker가 그동안 잠들지 않게 하는 역할도 한다.)
      let loaded = 0;
      let sentAt = 0;
      const onChunk = (n) => {
        loaded += n;
        const now = Date.now();
        if (now - sentAt < 1000) return;
        sentAt = now;
        chrome.runtime.sendMessage({ type: 'tps-progress', job: msg.job, loaded, total: msg.bytes || 0 }).catch(() => {});
      };
      const [video, audio] = await Promise.all([get(msg.video, onChunk), msg.audio ? get(msg.audio, onChunk) : null]);
      const result = TPSMux.mux(video, audio);
      const url = URL.createObjectURL(new Blob(result.parts, { type: 'video/mp4' }));
      live.set(url, setTimeout(() => revoke(url), REVOKE_AFTER));
      return { ok: true, url, size: result.size, info: result.info };
    } catch (err) {
      return { ok: false, error: errorText(err) };
    } finally {
      active--;
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.target !== 'tps-offscreen') return; // 다른 곳으로 가는 메시지
    if (msg.type === 'tps-mux') {
      run(msg).then(sendResponse);
      return true; // 비동기 응답
    }
    if (msg.type === 'tps-revoke') {
      revoke(msg.url);
      sendResponse({ live: live.size, active });
    }
  });
})();
