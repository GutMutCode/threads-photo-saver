// 따로 온 영상 파일과 소리 파일을 MP4 하나로 합친다 (다시 압축하지 않고 그대로 옮겨 담는다).
//
// Threads의 고화질 동영상은 "조각난 MP4" 두 개로 온다: 영상만 든 파일과 소리만 든 파일.
// 조각난 MP4는 [머리말 moov] 뒤에 [조각 정보 moof + 자료 mdat]가 되풀이되는 모양이다.
// 여기서는 두 파일의 조각 정보를 읽어 표본(영상 한 장, 소리 한 토막)의 위치·크기·길이를 모으고,
// 그것으로 보통 MP4의 표(stts, stsz, stsc, stco ...)를 새로 만들어 [ftyp][moov][mdat] 한 파일로 쓴다.
// 이렇게 만든 파일은 재생기·탐색기·편집 프로그램이 읽는 보통 MP4다.
(function (root) {
  'use strict';

  const MOVIE_TIMESCALE = 1000; // 합친 파일의 전체 시간 단위 (1초 = 1000)
  const CHUNK_SECONDS = 1; // 영상과 소리를 이 길이만큼씩 번갈아 담는다

  // ---- 읽기 ----
  function view(buf) {
    const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    return { u8, dv: new DataView(u8.buffer, u8.byteOffset, u8.byteLength) };
  }
  const fourcc = (u8, at) => String.fromCharCode(u8[at], u8[at + 1], u8[at + 2], u8[at + 3]);
  const u64 = (dv, at) => dv.getUint32(at) * 4294967296 + dv.getUint32(at + 4);
  const i64 = (dv, at) => dv.getInt32(at) * 4294967296 + dv.getUint32(at + 4);

  // start..end 안에 나란히 놓인 상자들
  function boxes(src, start, end) {
    const { u8, dv } = src;
    const out = [];
    let at = start;
    while (at + 8 <= end) {
      let size = dv.getUint32(at);
      let head = 8;
      const type = fourcc(u8, at + 4);
      if (size === 1) {
        size = u64(dv, at + 8);
        head = 16;
      } else if (size === 0) {
        size = end - at;
      }
      if (size < head || at + size > end) throw new Error(`파일이 중간에 끊겼습니다 (${type})`);
      out.push({ type, start: at, body: at + head, end: at + size });
      at += size;
    }
    return out;
  }
  const find = (list, type) => list.find((b) => b.type === type);
  const need = (list, type) => {
    const b = find(list, type);
    if (!b) throw new Error(`${type} 상자가 없습니다`);
    return b;
  };
  const bytes = (src, b) => src.u8.subarray(b.start, b.end);

  // 조각난 MP4 한 개(트랙 하나)를 읽는다.
  function parseSource(buf) {
    const src = view(buf);
    const { u8, dv } = src;
    const top = boxes(src, 0, u8.length);
    const moovKids = boxes(src, need(top, 'moov').body, need(top, 'moov').end);

    const mvhd = need(moovKids, 'mvhd');
    const movieTimescale = dv.getUint32(mvhd.body + (u8[mvhd.body] === 1 ? 20 : 12));

    const traks = moovKids.filter((b) => b.type === 'trak');
    if (traks.length !== 1) throw new Error('트랙이 하나인 파일만 다룹니다');
    const trakKids = boxes(src, traks[0].body, traks[0].end);
    const tkhd = need(trakKids, 'tkhd');
    const tkV1 = u8[tkhd.body] === 1;
    const trackId = dv.getUint32(tkhd.body + (tkV1 ? 20 : 12));
    const width = dv.getUint32(tkhd.body + (tkV1 ? 88 : 76)) >>> 16;
    const height = dv.getUint32(tkhd.body + (tkV1 ? 92 : 80)) >>> 16;

    const mdia = need(trakKids, 'mdia');
    const mdiaKids = boxes(src, mdia.body, mdia.end);
    const mdhd = need(mdiaKids, 'mdhd');
    const timescale = dv.getUint32(mdhd.body + (u8[mdhd.body] === 1 ? 20 : 12));
    if (!timescale || !movieTimescale) throw new Error('시간 단위가 0입니다');
    const hdlr = need(mdiaKids, 'hdlr');
    const handler = fourcc(u8, hdlr.body + 8); // vide, soun
    const minf = need(mdiaKids, 'minf');
    const minfKids = boxes(src, minf.body, minf.end);
    const stbl = need(minfKids, 'stbl');
    const stsd = need(boxes(src, stbl.body, stbl.end), 'stsd');
    const codec = fourcc(u8, stsd.body + 12); // vp09, avc1, mp4a ...

    // 편집 목록: 앞부분을 얼마나 건너뛰고 재생할지 (소리의 준비 구간 등)
    const edits = [];
    const edts = find(trakKids, 'edts');
    const elst = edts && find(boxes(src, edts.body, edts.end), 'elst');
    if (elst) {
      const v1 = u8[elst.body] === 1;
      const count = dv.getUint32(elst.body + 4);
      let at = elst.body + 8;
      for (let i = 0; i < count; i++) {
        const duration = v1 ? u64(dv, at) : dv.getUint32(at);
        const mediaTime = v1 ? i64(dv, at + 8) : dv.getInt32(at + 4);
        at += v1 ? 20 : 12;
        edits.push({ duration, mediaTime }); // duration은 원본의 전체 시간 단위, mediaTime은 트랙 시간 단위
      }
    }

    // 조각의 기본값
    let trex = { sdi: 1, duration: 0, size: 0, flags: 0 };
    const mvex = find(moovKids, 'mvex');
    if (mvex) {
      for (const b of boxes(src, mvex.body, mvex.end)) {
        if (b.type !== 'trex' || dv.getUint32(b.body + 4) !== trackId) continue;
        trex = {
          sdi: dv.getUint32(b.body + 8),
          duration: dv.getUint32(b.body + 12),
          size: dv.getUint32(b.body + 16),
          flags: dv.getUint32(b.body + 20),
        };
      }
    }

    // 표본 목록
    const offset = [];
    const size = [];
    const dur = [];
    const sync = [];
    const cto = [];
    const sdi = [];
    let dts = 0;
    let startTime = 0;

    for (const moof of top) {
      if (moof.type !== 'moof') continue;
      for (const traf of boxes(src, moof.body, moof.end)) {
        if (traf.type !== 'traf') continue;
        const kids = boxes(src, traf.body, traf.end);
        const tfhd = need(kids, 'tfhd');
        const flags = dv.getUint32(tfhd.body) & 0xffffff;
        if (dv.getUint32(tfhd.body + 4) !== trackId) continue;
        let p = tfhd.body + 8;
        let base = moof.start; // 자료 위치의 기준 (따로 적혀 있지 않으면 조각 정보의 시작)
        let defSdi = trex.sdi;
        let defDur = trex.duration;
        let defSize = trex.size;
        let defFlags = trex.flags;
        if (flags & 0x1) { base = u64(dv, p); p += 8; }
        if (flags & 0x2) { defSdi = dv.getUint32(p); p += 4; }
        if (flags & 0x8) { defDur = dv.getUint32(p); p += 4; }
        if (flags & 0x10) { defSize = dv.getUint32(p); p += 4; }
        if (flags & 0x20) { defFlags = dv.getUint32(p); p += 4; }

        // 이 조각이 시작하는 시각. 앞 조각과 틈이 있으면 앞 표본을 늘려 메운다.
        const tfdt = find(kids, 'tfdt');
        if (tfdt) {
          const t = u8[tfdt.body] === 1 ? u64(dv, tfdt.body + 4) : dv.getUint32(tfdt.body + 4);
          if (!offset.length) {
            startTime = t;
            dts = t;
          } else if (t > dts) {
            dur[dur.length - 1] += t - dts;
            dts = t;
          }
        }

        let next = null; // 앞 묶음의 자료가 끝난 자리
        for (const trun of kids) {
          if (trun.type !== 'trun') continue;
          const v1 = u8[trun.body] === 1;
          const tf = dv.getUint32(trun.body) & 0xffffff;
          const count = dv.getUint32(trun.body + 4);
          let q = trun.body + 8;
          let pos = next === null ? base : next;
          if (tf & 0x1) { pos = base + dv.getInt32(q); q += 4; }
          let first = null;
          if (tf & 0x4) { first = dv.getUint32(q); q += 4; }
          for (let i = 0; i < count; i++) {
            let d = defDur;
            let s = defSize;
            let f = i === 0 && first !== null ? first : defFlags;
            let c = 0;
            if (tf & 0x100) { d = dv.getUint32(q); q += 4; }
            if (tf & 0x200) { s = dv.getUint32(q); q += 4; }
            if (tf & 0x400) { f = dv.getUint32(q); q += 4; }
            if (tf & 0x800) { c = v1 ? dv.getInt32(q) : dv.getUint32(q); q += 4; }
            if (pos < 0 || pos + s > u8.length) throw new Error('표본이 파일 밖을 가리킵니다');
            offset.push(pos);
            size.push(s);
            dur.push(d);
            sync.push((f & 0x10000) === 0); // "기준 표본이 아님" 표시가 없으면 여기서부터 재생을 시작할 수 있다
            cto.push(c);
            sdi.push(defSdi);
            pos += s;
            dts += d;
          }
          next = pos;
        }
      }
    }
    if (!offset.length) throw new Error('표본이 없습니다');

    return {
      src,
      handler,
      codec,
      width,
      height,
      timescale,
      movieTimescale,
      startTime,
      mediaDuration: dts - startTime,
      edits,
      tkhd: bytes(src, tkhd),
      mdhd: bytes(src, mdhd),
      hdlr: bytes(src, hdlr),
      minfOthers: minfKids.filter((b) => b.type !== 'stbl').map((b) => bytes(src, b)), // vmhd/smhd, dinf
      stsd: bytes(src, stsd),
      samples: { offset, size, dur, sync, cto, sdi },
    };
  }

  // ---- 쓰기 ----
  function concat(parts) {
    let total = 0;
    for (const p of parts) total += p.length;
    const out = new Uint8Array(total);
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  }
  function u32s(...values) {
    const out = new Uint8Array(values.length * 4);
    const dv = new DataView(out.buffer);
    values.forEach((v, i) => dv.setUint32(i * 4, v >>> 0));
    return out;
  }
  const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
  function box(type, ...payloads) {
    const body = concat(payloads);
    const out = new Uint8Array(8 + body.length);
    new DataView(out.buffer).setUint32(0, out.length);
    out.set(ascii(type), 4);
    out.set(body, 8);
    return out;
  }
  // 숫자 배열을 32비트 표로
  function table(header, rows) {
    const out = new Uint8Array((header.length + rows.length) * 4);
    const dv = new DataView(out.buffer);
    let at = 0;
    for (const v of header) { dv.setUint32(at, v >>> 0); at += 4; }
    for (const v of rows) { dv.setUint32(at, v >>> 0); at += 4; }
    return out;
  }
  function setU64(dv, at, value) {
    dv.setUint32(at, Math.floor(value / 4294967296));
    dv.setUint32(at + 4, value >>> 0);
  }
  const toMovie = (value, timescale) => Math.round((value * MOVIE_TIMESCALE) / timescale);

  // 표본들을 덩어리로 묶는다: 원본에서 이어져 있고, 길이가 CHUNK_SECONDS를 넘지 않게.
  function makeChunks(track, order) {
    const { offset, size, dur, sdi } = track.samples;
    const chunks = [];
    let cur = null;
    let dts = 0;
    for (let i = 0; i < offset.length; i++) {
      const time = dts / track.timescale;
      if (!cur || offset[i] !== cur.end || sdi[i] !== cur.sdi || time - cur.time >= CHUNK_SECONDS) {
        cur = { order, first: i, count: 0, start: offset[i], end: offset[i], time, sdi: sdi[i], out: 0 };
        chunks.push(cur);
      }
      cur.count++;
      cur.end += size[i];
      dts += dur[i];
    }
    return chunks;
  }

  function buildStbl(track, chunks) {
    const { size, dur, sync, cto } = track.samples;
    const n = size.length;
    const parts = [track.stsd];

    // stts: 표본 길이 (같은 길이가 이어지면 한 줄로)
    const stts = [];
    for (let i = 0; i < n; i++) {
      if (stts.length && stts[stts.length - 1] === dur[i]) stts[stts.length - 2]++;
      else stts.push(1, dur[i]);
    }
    parts.push(box('stts', table([0, stts.length / 2], stts)));

    // ctts: 보여 주는 순서가 담긴 순서와 다를 때의 시간 차이
    if (cto.some((c) => c !== 0)) {
      const ctts = [];
      for (let i = 0; i < n; i++) {
        if (ctts.length && ctts[ctts.length - 1] === cto[i]) ctts[ctts.length - 2]++;
        else ctts.push(1, cto[i]);
      }
      const version = cto.some((c) => c < 0) ? 1 : 0;
      parts.push(box('ctts', table([version << 24, ctts.length / 2], ctts)));
    }

    // stss: 재생을 시작할 수 있는 표본 (모두 그렇다면 생략)
    if (!sync.every(Boolean)) {
      const stss = [];
      for (let i = 0; i < n; i++) if (sync[i]) stss.push(i + 1);
      parts.push(box('stss', table([0, stss.length], stss)));
    }

    // stsc: 덩어리마다 표본이 몇 개인지 (같은 개수가 이어지면 한 줄로)
    const stsc = [];
    chunks.forEach((c, i) => {
      const last = stsc.length - 3;
      if (stsc.length && stsc[last + 1] === c.count && stsc[last + 2] === c.sdi) return;
      stsc.push(i + 1, c.count, c.sdi);
    });
    parts.push(box('stsc', table([0, stsc.length / 3], stsc)));

    parts.push(box('stsz', table([0, 0, n], size)));
    parts.push(box('stco', table([0, chunks.length], chunks.map((c) => c.out))));
    return box('stbl', ...parts);
  }

  function buildTrak(track, id, chunks) {
    // 재생 길이: 편집 목록이 건너뛰는 앞부분을 뺀다.
    const skip = track.edits.length ? Math.max(0, track.edits[track.edits.length - 1].mediaTime) : 0;
    const playMedia = Math.max(0, track.mediaDuration - skip);
    const startMovie = toMovie(track.startTime, track.timescale);
    const playMovie = toMovie(playMedia, track.timescale);
    track.movieDuration = startMovie + playMovie;

    // tkhd: 원본을 복사해 트랙 번호와 길이만 고친다.
    const tkhd = track.tkhd.slice();
    const tk = new DataView(tkhd.buffer);
    if (tkhd[8] === 1) {
      tk.setUint32(28, id);
      setU64(tk, 36, track.movieDuration);
    } else {
      tk.setUint32(20, id);
      tk.setUint32(28, track.movieDuration);
    }

    // 편집 목록: (늦게 시작하면 빈 구간) + (앞부분을 건너뛴 본 구간)
    const rows = [];
    if (startMovie > 0) rows.push(startMovie, 0xffffffff, 0x00010000);
    if (skip > 0 || startMovie > 0) rows.push(playMovie, skip, 0x00010000);
    const edts = rows.length ? [box('edts', box('elst', table([0, rows.length / 3], rows)))] : [];

    const mdhd = track.mdhd.slice();
    const md = new DataView(mdhd.buffer);
    if (mdhd[8] === 1) setU64(md, 32, track.mediaDuration);
    else md.setUint32(24, track.mediaDuration);

    const minf = box('minf', ...track.minfOthers, buildStbl(track, chunks));
    return box('trak', tkhd, ...edts, box('mdia', mdhd, track.hdlr, minf));
  }

  function buildMoov(tracks, chunkLists) {
    const traks = tracks.map((t, i) => buildTrak(t, i + 1, chunkLists[i]));
    const duration = Math.max(...tracks.map((t) => t.movieDuration));
    const mvhd = box(
      'mvhd',
      u32s(0, 0, 0, MOVIE_TIMESCALE, duration, 0x00010000),
      Uint8Array.from([0x01, 0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), // 소리 크기 1.0 + 예약
      u32s(0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000), // 변환 없음
      u32s(0, 0, 0, 0, 0, 0),
      u32s(tracks.length + 1),
    );
    return box('moov', mvhd, ...traks);
  }

  // 영상 파일과 소리 파일(없으면 null)을 합친다.
  // 돌려주는 값: { parts: 이어 붙이면 MP4가 되는 조각들, size, info }
  function mux(videoBuf, audioBuf) {
    const tracks = [parseSource(videoBuf)];
    if (tracks[0].handler !== 'vide') throw new Error('영상 파일이 아닙니다');
    if (audioBuf) {
      const audio = parseSource(audioBuf);
      if (audio.handler !== 'soun') throw new Error('소리 파일이 아닙니다');
      tracks.push(audio);
    }

    const chunkLists = tracks.map((t, i) => makeChunks(t, i));
    // 영상과 소리 덩어리를 시간 순서로 번갈아 놓는다.
    const ordered = [].concat(...chunkLists).sort((a, b) => a.time - b.time || a.order - b.order);

    const ftyp = box('ftyp', ascii('isom'), u32s(0x200), ascii('isomiso2mp41'));
    // 표의 크기는 위치 값과 상관없으므로, 먼저 한 번 만들어 크기를 잰 뒤 위치를 채워 다시 만든다.
    const headSize = ftyp.length + buildMoov(tracks, chunkLists).length + 8;
    let pos = headSize;
    for (const c of ordered) {
      c.out = pos;
      pos += c.end - c.start;
    }
    if (pos > 0xffffffff) throw new Error('파일이 너무 큽니다 (4GB 초과)');
    const moov = buildMoov(tracks, chunkLists);
    if (ftyp.length + moov.length + 8 !== headSize) throw new Error('머리말 크기가 어긋났습니다');

    const mdatHead = new Uint8Array(8);
    new DataView(mdatHead.buffer).setUint32(0, pos - headSize + 8);
    mdatHead.set(ascii('mdat'), 4);

    const parts = [ftyp, moov, mdatHead];
    for (const c of ordered) parts.push(tracks[c.order].src.u8.subarray(c.start, c.end));

    const describe = (t) => ({
      codec: t.codec,
      width: t.width,
      height: t.height,
      samples: t.samples.size.length,
      seconds: t.movieDuration / MOVIE_TIMESCALE,
    });
    return {
      parts,
      size: pos,
      info: { video: describe(tracks[0]), audio: tracks[1] ? describe(tracks[1]) : null },
    };
  }

  const api = { mux, parseSource };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TPSMux = api;
})(typeof self !== 'undefined' ? self : this);
