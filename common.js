// content script와 service worker가 같이 쓰는 함수 모음.
(() => {
  // 저장 위치: 다운로드 폴더 아래의 하위 폴더 이름. 빈 문자열이면 다운로드 폴더에 바로 저장.
  const SUBFOLDER = 'Threads';
  // 코멘트를 모아 두는 기록 파일 이름 (사진과 같은 폴더에 만들어진다).
  const NOTES_FILE = '저장기록.md';
  // 동영상을 고화질(1080p)로 받을지. 고화질은 영상과 소리가 따로 와서 확장 프로그램이 하나로 합친다.
  // false로 바꾸면 항상 한 파일짜리 MP4(가로 720까지, H.264)로 받는다.
  const HIGH_QUALITY_VIDEO = true;
  // 고화질로 받을 최대 크기. 이보다 크면 한 파일짜리로 받는다 (합칠 때 파일 전체를 메모리에 올리기 때문).
  const HIGH_QUALITY_MAX_BYTES = 1024 * 1024 * 1024;

  // 고화질 동영상 정보가 쓸 수 있는 모양인지 확인하고 필요한 값만 남긴다.
  function cleanHd(hd) {
    if (!HIGH_QUALITY_VIDEO || !hd || typeof hd !== 'object') return null;
    if (!isMediaUrl(hd.video) || (hd.audio && !isMediaUrl(hd.audio))) return null;
    const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0);
    return { video: hd.video, audio: hd.audio || '', w: num(hd.w), h: num(hd.h), bytes: num(hd.bytes) };
  }

  function parse(src) {
    try {
      return new URL(src);
    } catch {
      return null;
    }
  }

  // Threads 미디어 서버(CDN) 주소인지 확인한다. 인스타그램과 같은 서버를 쓴다.
  // 예) https://scontent-icn2-1.cdninstagram.com/v/t51.82787-15/123_456_789_n.jpg?stp=...
  // 링크 미리보기 그림(external-...fbcdn.net)은 게시물의 사진이 아니므로 뺀다.
  function isMediaUrl(src) {
    const url = parse(src);
    if (!url || url.protocol !== 'https:') return false;
    if (/^external[-.]/.test(url.hostname)) return false;
    return /(^|\.)cdninstagram\.com$/.test(url.hostname) || /(^|\.)fbcdn\.net$/.test(url.hostname);
  }

  // 사진·동영상 주소를 비교용 키로 바꾼다. 같은 사진은 크기가 달라도 파일 이름이 같다.
  // 예) .../t51.82787-15/123_456_789_n.jpg?stp=dst-jpg_e35_s640x640 -> 123_456_789_n.jpg
  function mediaKey(src) {
    const url = parse(src);
    if (!url || !isMediaUrl(src)) return '';
    return url.pathname.split('/').pop() || '';
  }

  // 프로필 사진 주소인지 확인한다 (경로의 종류 번호가 -19로 끝난다).
  function isProfilePic(src) {
    const url = parse(src);
    return !!url && /\/t\d+\.\d+-19\//.test(url.pathname);
  }

  // 저장할 파일의 확장자
  function extOf(src, kind) {
    const url = parse(src);
    const m = url && /\.(\w{2,5})$/.exec(url.pathname);
    let ext = m ? m[1].toLowerCase() : '';
    if (kind === 'video') return ext === 'mov' || ext === 'webm' ? ext : 'mp4';
    // stp=dst-jpg_... 이면 서버가 그 형식으로 바꿔서 보낸다. (dst-jpegr은 HDR 정보가 든 JPEG)
    const dst = url && /dst-(jpg|jpeg|webp|png)/.exec(url.searchParams.get('stp') || '');
    if (dst) ext = dst[1];
    if (ext === 'jpeg') ext = 'jpg';
    return ['jpg', 'png', 'webp', 'heic', 'gif'].includes(ext) ? ext : 'jpg';
  }

  // 게시물 정보를 모를 때 파일 이름으로 쓸 미디어 ID
  function mediaId(src) {
    const key = mediaKey(src).replace(/\.\w+$/, '');
    return key ? key.slice(0, 80) : 'media';
  }

  // 파일 이름: 계정_게시물코드_순번.확장자 (게시물 정보를 못 찾으면 미디어 ID)
  function fileName(target, meta) {
    const clean = (s) => String(s).replace(/[^\w.-]/g, '_');
    let name;
    if (meta && meta.code) {
      name = meta.handle ? `${clean(meta.handle)}_${clean(meta.code)}` : clean(meta.code);
      if (meta.index) name += `_${clean(meta.index)}`;
    } else {
      name = clean(target.id);
    }
    return `${name}.${clean(target.ext)}`;
  }

  // 다운로드 폴더 기준 경로
  function inFolder(file) {
    return SUBFOLDER ? `${SUBFOLDER}/${file}` : file;
  }

  // 원본 게시물 주소. 계정을 모르면 /t/코드 로 적는다 (Threads가 게시물 주소로 넘겨 준다).
  function postUrl(handle, code) {
    if (!code) return '';
    return handle ? `https://www.threads.com/@${handle}/post/${code}` : `https://www.threads.com/t/${code}`;
  }

  function formatDate(ms) {
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  // 기록 파일 내용. records는 최신순 배열: { file, kind, note, handle, code, savedAt }
  function buildNotesMarkdown(records) {
    const lines = ['# Threads 저장 기록', '', `${records.length}건 · 최신순`, ''];
    for (const r of records) {
      const who = r.handle ? ` · @${r.handle}` : '';
      lines.push(`## ${formatDate(r.savedAt)}${who}`, '');
      // 동영상은 링크로, 사진은 그림으로 넣는다.
      if (r.kind === 'video') lines.push(`[▶ ${r.file}](${encodeURI(r.file)})`, '');
      else lines.push(`![${r.file}](${encodeURI(r.file)})`, '');
      for (const line of String(r.note).split(/\r?\n/)) lines.push(`> ${line}`.trimEnd());
      lines.push('');
      const link = postUrl(r.handle, r.code);
      if (link) lines.push(`[원본 게시물](${link})`, '');
    }
    return lines.join('\n');
  }

  // UTF-8 문자열을 base64로 (data: 주소로 텍스트 파일을 저장할 때 쓴다).
  function toBase64(text) {
    const bytes = new TextEncoder().encode(text);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin);
  }

  self.TPS = {
    NOTES_FILE,
    HIGH_QUALITY_MAX_BYTES,
    cleanHd,
    isMediaUrl,
    mediaKey,
    isProfilePic,
    extOf,
    mediaId,
    fileName,
    inFolder,
    postUrl,
    buildNotesMarkdown,
    toBase64,
  };
})();
