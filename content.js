(() => {
  const MEDIA_SELECTOR = 'img, video';
  const BTN_CLASS = 'tps-btn';
  const MIN_SIZE = 120; // 이보다 작은 그림(프로필 사진, 작은 미리보기 등)에는 버튼을 붙이지 않는다.
  // 게시물 주소: /@계정/post/코드, 사진 뷰어는 /@계정/post/코드/media
  const POST_RE = /\/@([A-Za-z0-9._]+)\/post\/([A-Za-z0-9_-]{5,})/;
  const CODE_RE = /^[A-Za-z0-9_-]{5,}$/;
  // Threads는 게시물 하나(인용된 게시물 포함)를 이 표시가 붙은 틀로 감싼다.
  const CONTAINER = '[data-pressable-container]';

  const ICON_DOWNLOAD =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v11m0 0l-4.5-4.5M12 14l4.5-4.5M5 19h14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const ICON_DONE =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const ICON_FAIL =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>';

  // ---- 게시물 데이터 ----
  // hook.js가 Threads의 게시물 데이터에서 읽어 보내 준 정보.
  const MAX_POSTS = 3000;
  const posts = new Map(); // 게시물 코드 -> { code, user, items: [{ kind, url, keys }] } (items는 게시물 안의 순서대로)
  const byKey = new Map(); // 사진·동영상 파일 이름 -> { code, index }

  const str = (v) => (typeof v === 'string' ? v : '');

  function addPost(raw) {
    if (!raw || typeof raw.code !== 'string' || !CODE_RE.test(raw.code) || !Array.isArray(raw.items)) return;
    const items = raw.items.map((it) => {
      if (!it || !TPS.isMediaUrl(it.url)) return null;
      return {
        kind: it.kind === 'video' ? 'video' : 'photo',
        url: it.url,
        hd: it.kind === 'video' ? TPS.cleanHd(it.hd) : null, // 고화질 동영상 (영상·소리가 따로 온다)
        keys: Array.isArray(it.keys) ? it.keys.filter((k) => typeof k === 'string' && k) : [],
      };
    });
    if (!items.some(Boolean)) return;
    posts.delete(raw.code);
    posts.set(raw.code, { code: raw.code, user: str(raw.user), items });
    items.forEach((it, index) => {
      if (it) for (const key of it.keys) byKey.set(key, { code: raw.code, index });
    });
  }

  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.source !== 'tps-hook' || !Array.isArray(e.data.posts)) return;
    for (const raw of e.data.posts) addPost(raw);
    while (posts.size > MAX_POSTS) posts.delete(posts.keys().next().value);
    while (byKey.size > MAX_POSTS * 20) byKey.delete(byKey.keys().next().value);
    schedule(); // 데이터가 늦게 도착한 사진·동영상에 버튼을 붙인다.
  });
  window.postMessage({ source: 'tps-content', type: 'ready' }, location.origin);

  // 게시물 안에서 파일 이름이 맞는 항목을 찾는다. 동영상 요소는 동영상 항목하고만 짝짓는다.
  function findInPost(post, keys, videoOnly) {
    for (const key of keys) {
      for (let index = 0; index < post.items.length; index++) {
        const item = post.items[index];
        if (item && item.keys.includes(key) && (!videoOnly || item.kind === 'video')) return { post, index, item };
      }
    }
    return null;
  }

  // 받아 둔 모든 게시물에서 파일 이름이 맞는 항목을 찾는다.
  function findAnywhere(keys, videoOnly) {
    for (const key of keys) {
      const hit = byKey.get(key);
      const post = hit && posts.get(hit.code);
      const item = post && post.items[hit.index];
      if (item && item.keys.includes(key) && (!videoOnly || item.kind === 'video')) return { post, index: hit.index, item };
    }
    return null;
  }

  // ---- 화면에서 게시물 정보 찾기 ----
  function parsePost(path) {
    const m = POST_RE.exec(path || '');
    return m ? { handle: m[1], code: m[2] } : null;
  }

  // 사진 뷰어가 열려 있는지 (주소가 /@계정/post/코드/media)
  const viewerOpen = () => /\/media\/?$/.test(location.pathname);

  // 사진·동영상이 화면에서 속해 있는 게시물의 계정과 코드
  function domPost(el) {
    // 낱장 사진은 뷰어로 가는 링크(/@계정/post/코드/media)에 싸여 있다.
    const wrap = el.closest('a[href*="/post/"]');
    if (wrap) {
      const post = parsePost(wrap.getAttribute('href'));
      if (post) return post;
    }
    // 사진 뷰어에서는 주소창이 그 게시물 주소다.
    if (viewerOpen() && el.closest('[role="dialog"]')) {
      const post = parsePost(location.pathname);
      if (post) return post;
    }
    // 가장 가까운 게시물 틀의 첫 게시물 링크(작성 시각 링크). 인용된 게시물은 틀이 따로 있다.
    const box = el.closest(CONTAINER);
    if (box) {
      for (const a of box.querySelectorAll('a[href*="/post/"]')) {
        const post = parsePost(a.getAttribute('href'));
        if (post) return post;
      }
    }
    return null;
  }

  // 게시물의 사진으로 볼 수 있는 그림인지 (프로필 사진, 링크 미리보기, 움직이는 스티커 제외)
  function isPostImage(img) {
    const src = img.currentSrc || img.src || '';
    return TPS.isMediaUrl(src) && !TPS.isProfilePic(src);
  }

  // 여러 장짜리 게시물에서 몇 번째 장인지 (0부터). 각 장은 왼쪽부터 차례로 놓여 있다.
  // 데이터와 짝짓지 못했을 때만 쓴다.
  function slotIndex(el) {
    const dialog = viewerOpen() ? el.closest('[role="dialog"]') : null;
    const box = el.closest(CONTAINER);
    const scope = dialog || box;
    if (!scope) return 0;
    const mine = el.getBoundingClientRect().left;
    const lefts = [];
    for (const m of scope.querySelectorAll(MEDIA_SELECTOR)) {
      if (m.clientWidth < MIN_SIZE || m.clientHeight < MIN_SIZE) continue;
      if (!dialog && m.closest(CONTAINER) !== box) continue; // 인용된 게시물의 사진은 세지 않는다.
      if (m.tagName === 'IMG' && !isPostImage(m)) continue;
      const left = m.getBoundingClientRect().left;
      if (left < mine - 8 && !lefts.some((x) => Math.abs(x - left) <= 8)) lefts.push(left);
    }
    return lefts.length;
  }

  // 화면의 그림에서 얻을 수 있는 가장 큰 주소
  function bestSrc(img) {
    let best = img.currentSrc || img.src || '';
    let bestWidth = 0;
    for (const part of (img.getAttribute('srcset') || '').split(',')) {
      const [url, size] = part.trim().split(/\s+/);
      const width = parseInt(size, 10) || 0;
      if (url && width > bestWidth) {
        best = url;
        bestWidth = width;
      }
    }
    return best;
  }

  // 데이터와 짝지을 때 쓸 파일 이름들. 동영상은 로그인한 화면에서 주소가 blob이라서
  // 같은 자리에 놓인 썸네일 그림의 이름도 같이 쓴다.
  function keysFor(el) {
    const keys = [TPS.mediaKey(el.currentSrc || el.src || '')];
    if (el.tagName === 'VIDEO') {
      keys.push(TPS.mediaKey(el.poster || ''));
      const r = el.getBoundingClientRect();
      for (let up = el.parentElement, depth = 0; up && depth < 14; up = up.parentElement, depth++) {
        const q = up.getBoundingClientRect();
        if (q.width === 0 && q.height === 0) continue;
        // 동영상 자리보다 커지면 다른 장이나 게시물 전체이므로 멈춘다.
        if (q.width > r.width + 16 || q.height > r.height + 16) break;
        const imgs = up.querySelectorAll('img');
        if (!imgs.length) continue;
        for (const img of imgs) keys.push(TPS.mediaKey(img.currentSrc || img.src || ''));
        break;
      }
    }
    return keys.filter(Boolean);
  }

  // 사진·동영상이 무엇이고, 무엇을 받아야 하는지 정리한다. 게시물과 관계없는 그림이면 null.
  function describe(el) {
    const isVideo = el.tagName === 'VIDEO';
    const keys = keysFor(el);
    const dom = domPost(el);
    const shown = dom ? posts.get(dom.code) : null;

    // 1) 화면에서 속한 게시물의 데이터에서 찾는다. 2) 못 찾으면 받아 둔 모든 데이터에서 찾는다.
    let found = (shown && findInPost(shown, keys, isVideo)) || findAnywhere(keys, isVideo);
    // 3) 파일 이름으로 못 찾으면, 화면에서 센 순번의 항목이 같은 종류일 때만 믿는다.
    if (!found && shown) {
      const index = slotIndex(el);
      const item = shown.items[index];
      if (item && item.kind === (isVideo ? 'video' : 'photo')) found = { post: shown, index, item };
    }

    if (found) {
      const handle = found.post.user || (dom && dom.code === found.post.code ? dom.handle : '');
      return {
        kind: found.item.kind,
        url: found.item.url,
        hd: found.item.hd || null,
        meta: { handle, code: found.post.code, index: String(found.index + 1) },
      };
    }
    // 데이터가 없는 경우: 화면에서 게시물을 알 수 있을 때만 받는다.
    // 사진은 화면의 주소로, 동영상은 요소에 파일 주소가 그대로 들어 있을 때(로그아웃 화면)만 받을 수 있다.
    if (!dom) return null;
    const src = el.currentSrc || el.src || '';
    return {
      kind: isVideo ? 'video' : 'photo',
      url: isVideo ? (TPS.isMediaUrl(src) ? src : '') : bestSrc(el),
      meta: { handle: dom.handle, code: dom.code, index: String(slotIndex(el) + 1) },
    };
  }

  // 버튼을 붙일 사진·동영상인지
  function eligible(el) {
    if (el.clientWidth < MIN_SIZE || el.clientHeight < MIN_SIZE) return false;
    if (el.tagName === 'IMG' && !isPostImage(el)) return false;
    return !!describe(el);
  }

  function flash(btn, state, icon) {
    btn.dataset.state = state;
    btn.innerHTML = icon;
    clearTimeout(btn._tpsTimer);
    btn._tpsTimer = setTimeout(() => {
      delete btn.dataset.state;
      btn.innerHTML = ICON_DOWNLOAD;
    }, 1600);
  }

  // 버튼이 붙은 사진·동영상에서 저장할 내용을 뽑는다. Threads가 화면을 다시 그리면 요소가 사라질 수
  // 있으므로 입력창을 열 때 미리 뽑아 둔다.
  function payloadOf(btn) {
    const el = btn._tpsEl;
    return el && el.isConnected ? describe(el) : null;
  }

  // ---- 버튼 옆 알림 ----
  // 동영상을 어떤 화질로 받는지·받았는지 버튼 왼쪽에 잠깐 보여 준다.
  const notes = new Map(); // 작업 번호 -> 알림 요소 (고화질을 받는 동안)

  function showNote(btn, text, ms) {
    const el = document.createElement('div');
    el.className = 'tps-note';
    el.setAttribute('role', 'status');
    el.textContent = text;
    document.body.appendChild(el);
    const r = btn.getBoundingClientRect();
    el.style.top = `${Math.max(4, r.top + r.height / 2 - el.offsetHeight / 2)}px`;
    el.style.left = `${Math.max(4, r.left - el.offsetWidth - 8)}px`;
    if (ms) setTimeout(() => el.remove(), ms);
    return el;
  }

  // 저장 결과를 알림 글로
  function videoNote(video) {
    if (!video) return '';
    if (video.hd) return `고화질로 저장 (${video.w}×${video.h})`;
    if (video.reason) return '기본 화질로 저장 (고화질을 받지 못함)';
    return '기본 화질로 저장';
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.type !== 'tps-progress') return;
    const el = notes.get(msg.job);
    if (el && msg.total > 0) el.textContent = `고화질 받는 중… ${Math.min(99, Math.floor((msg.loaded / msg.total) * 100))}%`;
  });

  async function save(btn, payload, note) {
    if (!payload) return;
    btn.dataset.state = 'busy';
    // 고화질 동영상은 받아서 합치느라 몇 초 걸리므로 진행 상황을 보여 준다.
    const job = payload.hd ? `${Date.now()}-${Math.random().toString(36).slice(2)}` : '';
    if (job) notes.set(job, showNote(btn, '고화질 받는 중…', 0));
    const clearNote = () => {
      if (!job) return;
      notes.get(job).remove();
      notes.delete(job);
    };
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'tps-download',
        kind: payload.kind,
        url: payload.url || '',
        hd: payload.hd || null,
        job,
        meta: payload.meta,
        note: note || '',
      });
      clearNote();
      if (res && res.ok) {
        btn.title = BTN_TITLE;
        flash(btn, 'done', ICON_DONE);
        const text = videoNote(res.video);
        if (text) showNote(btn, text, 3500);
        // 고화질을 받지 못한 까닭은 버튼에 마우스를 올리면 보인다.
        if (res.video && res.video.reason) btn.title = `${BTN_TITLE}\n고화질을 받지 못한 까닭: ${res.video.reason}`;
      } else {
        btn.title = (res && res.error) || '저장에 실패했습니다.';
        flash(btn, 'fail', ICON_FAIL);
      }
    } catch (err) {
      clearNote();
      // 확장 프로그램을 새로고침한 뒤에는 페이지도 새로고침해야 한다.
      btn.title = '페이지를 새로고침한 뒤 다시 시도하세요.';
      flash(btn, 'fail', ICON_FAIL);
    }
  }

  // ---- 코멘트 입력창 ----
  const POP_WIDTH = 300;
  let pop = null;

  function closePop() {
    if (pop) pop.remove();
    pop = null;
  }

  function openPop(btn) {
    closePop();
    const payload = payloadOf(btn);
    if (!payload) return;

    const el = document.createElement('div');
    el.className = 'tps-pop';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', '저장 코멘트');
    el.innerHTML =
      '<textarea class="tps-pop-text" rows="3" placeholder="왜 저장하나요? (비워 두면 코멘트 없이 저장)"></textarea>' +
      '<div class="tps-pop-row">' +
      '<span class="tps-pop-hint">Enter 저장 · Esc 취소</span>' +
      '<button type="button" class="tps-pop-cancel">취소</button>' +
      '<button type="button" class="tps-pop-save">저장</button>' +
      '</div>';
    const text = el.querySelector('.tps-pop-text');

    const submit = () => {
      const note = text.value.trim();
      closePop();
      save(btn, payload, note);
    };

    // 키 입력은 아래의 window 단계 처리에서 넘겨받는다.
    el._tpsKeydown = (e) => {
      // 한글 조합 중의 Enter는 글자 확정이므로 저장하지 않는다.
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter' && !e.shiftKey && e.target === text) {
        e.preventDefault();
        submit();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closePop();
      }
    };
    el.querySelector('.tps-pop-save').addEventListener('click', submit);
    el.querySelector('.tps-pop-cancel').addEventListener('click', closePop);

    // 입력창 안의 클릭·포커스 이동이 Threads의 동작(뷰어 닫기, 포커스 되돌리기)으로 넘어가지 않게 한다.
    const stop = (e) => e.stopPropagation();
    for (const type of [
      'click', 'dblclick', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'touchstart', 'touchend', 'wheel',
      'focusin', 'focusout',
    ]) {
      el.addEventListener(type, stop);
    }

    // 문서 맨 위에 붙인다. 사진 뷰어 안쪽에 붙이면 뷰어의 다른 층에 가려질 수 있다.
    document.body.appendChild(el);

    // 버튼 아래(공간이 없으면 위)에 띄운다.
    const r = btn.getBoundingClientRect();
    const left = Math.min(Math.max(8, r.right - POP_WIDTH), window.innerWidth - POP_WIDTH - 8);
    let top = r.bottom + 8;
    if (top + el.offsetHeight > window.innerHeight - 8) top = Math.max(8, r.top - el.offsetHeight - 8);
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    // 상위 요소에 transform이 걸려 있으면 fixed 기준이 달라지므로 어긋난 만큼 바로잡는다.
    const placed = el.getBoundingClientRect();
    if (Math.abs(placed.left - left) > 1 || Math.abs(placed.top - top) > 1) {
      el.style.left = `${left - (placed.left - left)}px`;
      el.style.top = `${top - (placed.top - top)}px`;
    }

    pop = el;
    text.focus();
  }

  // 입력창 바깥을 누르면 닫는다.
  document.addEventListener(
    'pointerdown',
    (e) => {
      if (pop && e.target instanceof Node && !pop.contains(e.target)) closePop();
    },
    true,
  );

  // 입력창의 키 입력은 가장 먼저(window 단계에서) 받아 처리하고 전파를 멈춘다.
  // 그래야 Esc나 방향키가 Threads로 넘어가 사진 뷰어가 닫히거나 다음 장으로 넘어가지 않는다.
  for (const type of ['keydown', 'keyup', 'keypress']) {
    window.addEventListener(
      type,
      (e) => {
        if (!pop || !(e.target instanceof Node) || !pop.contains(e.target)) return;
        e.stopImmediatePropagation();
        if (type === 'keydown' && pop._tpsKeydown) pop._tpsKeydown(e);
      },
      true,
    );
  }

  const BTN_TITLE = '저장 (Shift+클릭: 코멘트 없이 바로 저장)';

  function makeButton() {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = BTN_CLASS;
    btn.title = BTN_TITLE;
    btn.setAttribute('aria-label', '저장');
    btn.innerHTML = ICON_DOWNLOAD;

    // 버튼을 눌러도 사진 뷰어가 열리거나 동영상이 재생·정지되지 않도록 이벤트를 여기서 멈춘다.
    const stop = (e) => e.stopPropagation();
    for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'dblclick']) {
      btn.addEventListener(type, stop);
    }
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      // 클릭: 코멘트 입력창을 연다. Shift+클릭: 코멘트 없이 바로 저장한다.
      if (e.shiftKey) save(btn, payloadOf(btn), '');
      else openPop(btn);
    });
    return btn;
  }

  // 사진·동영상과 크기·자리가 같은 가장 바깥 상위 요소. 버튼은 여기에 붙인다.
  // Threads는 사진을 뷰어 링크로 감싸고 동영상 위에 재생 조작 층을 덮어 두기 때문에
  // 바로 옆에 붙이면 버튼이 그 밑에 깔린다.
  function findZone(el) {
    const r = el.getBoundingClientRect();
    let zone = null;
    for (let up = el.parentElement, depth = 0; up && depth < 30; up = up.parentElement, depth++) {
      const q = up.getBoundingClientRect();
      if (q.width === 0 && q.height === 0) continue; // 자리를 차지하지 않는 요소(picture, display: contents)는 건너뛴다.
      if (Math.abs(q.width - r.width) > 4 || Math.abs(q.height - r.height) > 4) break;
      if (Math.abs(q.left - r.left) > 4 || Math.abs(q.top - r.top) > 4) break;
      zone = up;
    }
    return zone || el.parentElement;
  }

  // 사진 뷰어 안인지 밖인지. 뷰어는 피드 위에 겹쳐 뜨므로, 자리가 겹쳐도 서로 다른 것으로 본다.
  const layerOf = (node) => node.closest('[role="dialog"]');

  // 같은 자리에 이미 붙어 있는 버튼을 찾는다 (동영상과 그 썸네일 그림은 자리가 겹친다).
  function overlappingButton(zone) {
    const r = zone.getBoundingClientRect();
    const layer = layerOf(zone);
    for (const btn of document.querySelectorAll(`.${BTN_CLASS}`)) {
      const other = btn.parentElement;
      if (!other || layerOf(other) !== layer) continue;
      const q = other.getBoundingClientRect();
      const w = Math.min(r.right, q.right) - Math.max(r.left, q.left);
      const h = Math.min(r.bottom, q.bottom) - Math.max(r.top, q.top);
      if (w <= 0 || h <= 0) continue;
      const smaller = Math.min(r.width * r.height, q.width * q.height);
      if (smaller > 0 && (w * h) / smaller > 0.7) return btn;
    }
    return null;
  }

  // Threads(React)가 이 요소를 넘겨받았는지 hook.js에 물어본다 (hook.js의 'tps-is-live' 설명 참고).
  function isLive(node) {
    return !node.dispatchEvent(new CustomEvent('tps-is-live', { bubbles: true, cancelable: true }));
  }

  const attached = new WeakMap(); // 사진·동영상 요소 -> 버튼
  const waiting = new WeakMap(); // 아직 넘겨받지 않은 요소 -> 처음 본 시각
  const MAX_WAIT = 8000; // 이만큼 기다려도 답이 없으면(hook.js가 없는 경우 등) 그냥 붙인다.
  let retry = false; // 이번 훑기에서 미룬 요소가 있는지

  function attach(el) {
    const known = attached.get(el);
    if (known && known.isConnected) return;
    if (!el.parentElement || !eligible(el)) return;

    const zone = findZone(el);
    // 서버에서 그려 온 화면을 React가 넘겨받기 전에 버튼을 끼워 넣으면 Threads가 화면을 통째로 다시 그린다.
    // 상위 요소(zone)는 그 안쪽이 모두 끝난 뒤에 넘겨받으므로, zone까지 넘겨받았으면 안전하다.
    if (!isLive(el) || !isLive(zone)) {
      const since = waiting.get(el) || Date.now();
      waiting.set(el, since);
      if (Date.now() - since < MAX_WAIT) {
        retry = true;
        return;
      }
    }
    const isVideo = el.tagName === 'VIDEO';
    let btn = zone.querySelector(`:scope > .${BTN_CLASS}`) || overlappingButton(zone);
    // 썸네일 그림에 먼저 붙은 버튼은 나중에 나타난 동영상 층 밑에 깔릴 수 있으므로 동영상 쪽으로 옮긴다.
    if (btn && isVideo && btn.parentElement && !zone.contains(btn) && !btn.parentElement.contains(zone)) {
      btn.remove();
      btn = null;
    }
    if (!btn) {
      zone.classList.add('tps-zone');
      // 버튼의 배치 기준이 되도록 한다.
      if (getComputedStyle(zone).position === 'static') zone.classList.add('tps-zone-static');
      btn = makeButton();
      zone.appendChild(btn);
    }
    // Threads가 요소를 새로 그리면 새 요소로 바꿔 기억한다. 같은 자리에 동영상과 썸네일이 함께 있으면 동영상을 우선한다.
    const current = btn._tpsEl;
    const home = btn.parentElement;
    const keep =
      current &&
      current.isConnected &&
      home.contains(current) &&
      ((current.tagName === 'VIDEO' && !isVideo) || !home.contains(el));
    if (!keep) btn._tpsEl = el;
    attached.set(el, btn);
  }

  function scan() {
    scheduled = false;
    // Threads가 화면을 다시 그려서 가리키던 사진·동영상이 사라진 버튼은 지운다.
    // (남겨 두면 엉뚱한 자리에 남아 다른 사진을 가리게 된다. 필요한 버튼은 아래에서 다시 붙는다.)
    for (const btn of document.querySelectorAll(`.${BTN_CLASS}`)) {
      if (!btn._tpsEl || !btn._tpsEl.isConnected || !btn.parentElement.contains(btn._tpsEl)) btn.remove();
    }
    retry = false;
    for (const el of document.querySelectorAll(MEDIA_SELECTOR)) attach(el);
    // 넘겨받기를 기다리는 요소가 있으면 조금 뒤에 다시 본다 (넘겨받을 때는 화면이 바뀌지 않아 감시에 걸리지 않는다).
    if (retry) setTimeout(schedule, 300);
  }

  let scheduled = false;
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(scan, 100);
  }

  // ---- 우클릭 메뉴 ----
  // 사진 위에 다른 층이 덮여 있으면 우클릭이 사진에 닿지 않는다.
  // 우클릭한 자리 밑에 있는 사진·동영상을 찾아 기억해 둔다.
  let lastContext = null;
  document.addEventListener(
    'contextmenu',
    (e) => {
      lastContext = null;
      for (const el of document.elementsFromPoint(e.clientX, e.clientY)) {
        if ((el.tagName === 'IMG' || el.tagName === 'VIDEO') && eligible(el)) {
          lastContext = describe(el);
          break;
        }
      }
    },
    true,
  );

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.type !== 'tps-last-context') return;
    sendResponse({ payload: lastContext });
  });

  new MutationObserver(schedule).observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['src', 'srcset'],
  });
  window.addEventListener('load', schedule);
  schedule();
})();
