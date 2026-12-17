    // ==================== 可拖曳跳轉修復（重新封裝） ====================
    // MediaRecorder 輸出的是「串流格式」：
    //  - WebM：沒有 Duration、沒有 Cues（跳轉索引）
    //  - MP4 ：分段式 fMP4（moov 內沒有樣本表）
    // 這裡把它們重新封裝成「完整索引」的一般檔案，播放器才能拖曳時間軸。

    // ---------- 共用工具 ----------
    function concatBytes(parts) {
      const total = parts.reduce((s, p) => s + p.length, 0);
      const out = new Uint8Array(total);
      let o = 0;
      for (const p of parts) { out.set(p, o); o += p.length; }
      return out;
    }

    // ---------- WebM / EBML ----------
    const EBML_IDS = {
      EBML: 0x1A45DFA3, SEGMENT: 0x18538067, SEEKHEAD: 0x114D9B74, INFO: 0x1549A966,
      TRACKS: 0x1654AE6B, CLUSTER: 0x1F43B675, CUES: 0x1C53BB6B, TAGS: 0x1254C367,
      CHAPTERS: 0x1043A770, ATTACHMENTS: 0x1941A469,
      TIMECODE_SCALE: 0x2AD7B1, DURATION: 0x4489, TIMECODE: 0xE7,
      SIMPLEBLOCK: 0xA3, BLOCKGROUP: 0xA0, BLOCK: 0xA1, BLOCK_DURATION: 0x9B, REFERENCE_BLOCK: 0xFB,
      TRACK_ENTRY: 0xAE, TRACK_NUMBER: 0xD7, TRACK_TYPE: 0x83
    };
    const EBML_LEVEL1 = new Set([
      EBML_IDS.SEEKHEAD, EBML_IDS.INFO, EBML_IDS.TRACKS, EBML_IDS.CLUSTER, EBML_IDS.CUES,
      EBML_IDS.TAGS, EBML_IDS.CHAPTERS, EBML_IDS.ATTACHMENTS
    ]);

    // 讀取元素 ID（保留標記位元）
    function ebmlReadId(b, pos) {
      if (pos >= b.length) return null;
      const first = b[pos];
      let len = 1;
      while (len <= 4 && !(first & (0x80 >> (len - 1)))) len++;
      if (len > 4 || pos + len > b.length) return null;
      let id = 0;
      for (let i = 0; i < len; i++) id = id * 256 + b[pos + i];
      return { id, len };
    }

    // 讀取大小（可能為「未知大小」）
    function ebmlReadSize(b, pos) {
      if (pos >= b.length) return null;
      const first = b[pos];
      let len = 1;
      while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
      if (len > 8 || pos + len > b.length) return null;
      let val = first & ((0x80 >> (len - 1)) - 1);
      let allOnes = val === ((0x80 >> (len - 1)) - 1);
      for (let i = 1; i < len; i++) {
        val = val * 256 + b[pos + i];
        if (b[pos + i] !== 0xFF) allOnes = false;
      }
      return { size: allOnes ? -1 : val, len };
    }

    function ebmlReadUint(b, start, end) {
      let v = 0;
      for (let i = start; i < end; i++) v = v * 256 + b[i];
      return v;
    }

    function ebmlHeader(b, pos) {
      const idr = ebmlReadId(b, pos);
      if (!idr) return null;
      const szr = ebmlReadSize(b, pos + idr.len);
      if (!szr) return null;
      const dataStart = pos + idr.len + szr.len;
      return { id: idr.id, headerLen: idr.len + szr.len, dataStart, size: szr.size };
    }

    function ebmlIdBytes(id) {
      const out = [];
      let v = id;
      while (v > 0) { out.unshift(v % 256); v = Math.floor(v / 256); }
      return new Uint8Array(out);
    }

    function ebmlSizeBytes(n) {
      let len = 1;
      while (len < 8 && n >= Math.pow(2, 7 * len) - 1) len++;
      const out = new Uint8Array(len);
      let v = n;
      for (let i = len - 1; i >= 0; i--) { out[i] = v % 256; v = Math.floor(v / 256); }
      out[0] |= 0x80 >> (len - 1);
      return out;
    }

    function ebmlElem(id, payload) {
      return concatBytes([ebmlIdBytes(id), ebmlSizeBytes(payload.length), payload]);
    }

    function ebmlUintFixed(id, value, width) {
      const p = new Uint8Array(width);
      let v = value;
      for (let i = width - 1; i >= 0; i--) { p[i] = v % 256; v = Math.floor(v / 256); }
      return ebmlElem(id, p);
    }

    function ebmlFloat64(id, value) {
      const p = new Uint8Array(8);
      new DataView(p.buffer).setFloat64(0, value, false);
      return ebmlElem(id, p);
    }

    // 解析一個 Cluster 的子元素，取得所有 Block 資訊
    function parseWebmCluster(b, start, end, videoTracks) {
      let clusterTime = 0;
      const blocks = [];
      let pos = start;
      while (pos < end) {
        const h = ebmlHeader(b, pos);
        if (!h) break;
        const dEnd = h.size < 0 ? end : Math.min(end, h.dataStart + h.size);
        if (h.id === EBML_IDS.TIMECODE) {
          clusterTime = ebmlReadUint(b, h.dataStart, dEnd);
        } else if (h.id === EBML_IDS.SIMPLEBLOCK || h.id === EBML_IDS.BLOCKGROUP) {
          let bStart = h.dataStart, bEnd = dEnd, keyframe = null, blockDur = 0, isGroup = false, hasRef = false;
          if (h.id === EBML_IDS.BLOCKGROUP) {
            isGroup = true;
            let p2 = h.dataStart;
            while (p2 < dEnd) {
              const h2 = ebmlHeader(b, p2);
              if (!h2) break;
              const e2 = Math.min(dEnd, h2.dataStart + Math.max(0, h2.size));
              if (h2.id === EBML_IDS.BLOCK) { bStart = h2.dataStart; bEnd = e2; }
              else if (h2.id === EBML_IDS.BLOCK_DURATION) blockDur = ebmlReadUint(b, h2.dataStart, e2);
              else if (h2.id === EBML_IDS.REFERENCE_BLOCK) hasRef = true;
              p2 = e2;
            }
          }
          const tr = ebmlReadSize(b, bStart);
          if (tr && bStart + tr.len + 3 <= bEnd) {
            const track = tr.size;
            let rel = (b[bStart + tr.len] << 8) | b[bStart + tr.len + 1];
            if (rel & 0x8000) rel -= 0x10000;
            const flags = b[bStart + tr.len + 2];
            keyframe = isGroup ? !hasRef : !!(flags & 0x80);
            blocks.push({ track, time: clusterTime + rel, keyframe, dur: blockDur });
          }
        }
        pos = dEnd;
      }
      return { clusterTime, blocks };
    }

    // 重新封裝 WebM：補上 Duration + Cues，並把 Segment / Cluster 都改為明確大小
    function remuxWebm(bytes) {
      const top = ebmlHeader(bytes, 0);
      if (!top || top.id !== EBML_IDS.EBML) throw new Error('不是 WebM');
      const ebmlHeaderBytes = bytes.subarray(0, top.dataStart + top.size);
      const seg = ebmlHeader(bytes, ebmlHeaderBytes.length);
      if (!seg || seg.id !== EBML_IDS.SEGMENT) throw new Error('找不到 Segment');
      const segEnd = seg.size < 0 ? bytes.length : Math.min(bytes.length, seg.dataStart + seg.size);

      let infoRaw = null, tracksRaw = null;
      const clusters = [];
      let pos = seg.dataStart;
      while (pos < segEnd) {
        const h = ebmlHeader(bytes, pos);
        if (!h) break;
        let dEnd;
        if (h.size >= 0) {
          dEnd = Math.min(segEnd, h.dataStart + h.size);
        } else {
          // 未知大小（串流 Cluster）：掃描到下一個第一層元素為止
          let p = h.dataStart;
          dEnd = segEnd;
          while (p < segEnd) {
            const c = ebmlHeader(bytes, p);
            if (!c) { dEnd = p; break; }
            if (EBML_LEVEL1.has(c.id)) { dEnd = p; break; }
            if (c.size < 0) { dEnd = segEnd; break; }
            p = Math.min(segEnd, c.dataStart + c.size);
          }
        }
        if (h.id === EBML_IDS.INFO) infoRaw = { start: h.dataStart, end: dEnd };
        else if (h.id === EBML_IDS.TRACKS) tracksRaw = { start: pos, end: dEnd, dataStart: h.dataStart };
        else if (h.id === EBML_IDS.CLUSTER) clusters.push({ start: h.dataStart, end: dEnd });
        pos = dEnd;
      }
      if (!infoRaw || !tracksRaw || clusters.length === 0) throw new Error('結構不完整');

      // 找出影片軌道編號
      const videoTracks = new Set();
      const allTracks = new Set();
      {
        let p = tracksRaw.dataStart;
        while (p < tracksRaw.end) {
          const h = ebmlHeader(bytes, p);
          if (!h) break;
          const e = Math.min(tracksRaw.end, h.dataStart + Math.max(0, h.size));
          if (h.id === EBML_IDS.TRACK_ENTRY) {
            let num = 0, type = 0, q = h.dataStart;
            while (q < e) {
              const c = ebmlHeader(bytes, q);
              if (!c) break;
              const ce = Math.min(e, c.dataStart + Math.max(0, c.size));
              if (c.id === EBML_IDS.TRACK_NUMBER) num = ebmlReadUint(bytes, c.dataStart, ce);
              else if (c.id === EBML_IDS.TRACK_TYPE) type = ebmlReadUint(bytes, c.dataStart, ce);
              q = ce;
            }
            allTracks.add(num);
            if (type === 1) videoTracks.add(num);
          }
          p = e;
        }
      }
      if (videoTracks.size === 0) allTracks.forEach((t) => videoTracks.add(t));

      // Info：讀 TimecodeScale，去掉舊的 Duration
      let timecodeScale = 1000000;
      const infoKept = [];
      {
        let p = infoRaw.start;
        while (p < infoRaw.end) {
          const h = ebmlHeader(bytes, p);
          if (!h) break;
          const e = Math.min(infoRaw.end, h.dataStart + Math.max(0, h.size));
          if (h.id === EBML_IDS.TIMECODE_SCALE) timecodeScale = ebmlReadUint(bytes, h.dataStart, e);
          if (h.id !== EBML_IDS.DURATION) infoKept.push(bytes.subarray(p, e));
          p = e;
        }
      }

      // 解析所有 Cluster
      let maxEnd = 0;
      const cueCandidates = []; // {time, clusterIndex}
      const videoTimes = [];
      clusters.forEach((c, idx) => {
        const info = parseWebmCluster(bytes, c.start, c.end, videoTracks);
        c.time = info.clusterTime;
        for (const bl of info.blocks) {
          const isVideo = videoTracks.has(bl.track);
          if (isVideo) videoTimes.push(bl.time);
          maxEnd = Math.max(maxEnd, bl.time + (bl.dur || 0));
          if (isVideo && bl.keyframe) cueCandidates.push({ time: bl.time, track: bl.track, clusterIndex: idx });
        }
      });
      // 估計最後一格長度
      videoTimes.sort((a, b) => a - b);
      let frameDelta = 33;
      if (videoTimes.length > 1) {
        frameDelta = Math.max(1, Math.round((videoTimes[videoTimes.length - 1] - videoTimes[0]) / (videoTimes.length - 1)));
      }
      const lastVideo = videoTimes.length ? videoTimes[videoTimes.length - 1] : 0;
      const durationTicks = Math.max(maxEnd, lastVideo + frameDelta);

      // 重新組裝 Cluster（改成明確大小）
      const clusterParts = clusters.map((c) => {
        const payload = bytes.subarray(c.start, c.end);
        return [concatBytes([ebmlIdBytes(EBML_IDS.CLUSTER), ebmlSizeBytes(payload.length)]), payload];
      });
      const clusterSizes = clusterParts.map((p) => p[0].length + p[1].length);

      const infoBytes = ebmlElem(EBML_IDS.INFO, concatBytes([...infoKept, ebmlFloat64(EBML_IDS.DURATION, durationTicks)]));
      const tracksBytes = bytes.subarray(tracksRaw.start, tracksRaw.end);

      const buildCues = (clusterOffsets) => {
        const points = cueCandidates.map((cc) => {
          const posEl = ebmlUintFixed(0xF1, clusterOffsets ? clusterOffsets[cc.clusterIndex] : 0, 4); // CueClusterPosition
          const trk = ebmlUintFixed(0xF7, cc.track, 1); // CueTrack
          const tp = ebmlElem(0xB7, concatBytes([trk, posEl])); // CueTrackPositions
          return ebmlElem(0xBB, concatBytes([ebmlUintFixed(0xB3, cc.time, 4), tp])); // CuePoint
        });
        return ebmlElem(EBML_IDS.CUES, concatBytes(points));
      };
      const buildSeekHead = (pInfo, pTracks, pCues, pCluster) => {
        const entry = (id, p) => ebmlElem(0x4DBB, concatBytes([
          ebmlElem(0x53AB, ebmlIdBytes(id)), ebmlUintFixed(0x53AC, p, 4)
        ]));
        return ebmlElem(EBML_IDS.SEEKHEAD, concatBytes([
          entry(EBML_IDS.INFO, pInfo), entry(EBML_IDS.TRACKS, pTracks),
          entry(EBML_IDS.CUES, pCues), entry(EBML_IDS.CLUSTER, pCluster)
        ]));
      };

      const seekLen = buildSeekHead(0, 0, 0, 0).length;
      const cuesLen = buildCues(null).length;
      const pInfo = seekLen;
      const pTracks = pInfo + infoBytes.length;
      const pCues = pTracks + tracksBytes.length;
      const pCluster = pCues + cuesLen;
      const offsets = [];
      let acc = pCluster;
      for (const s of clusterSizes) { offsets.push(acc); acc += s; }
      const segPayloadLen = acc;

      const parts = [
        ebmlHeaderBytes,
        concatBytes([ebmlIdBytes(EBML_IDS.SEGMENT), ebmlSizeBytes(segPayloadLen)]),
        buildSeekHead(pInfo, pTracks, pCues, pCluster),
        infoBytes,
        tracksBytes,
        buildCues(offsets)
      ];
      for (const [hdr, payload] of clusterParts) { parts.push(hdr); parts.push(payload); }
      return parts;
    }

    // ---------- MP4（fMP4 → 一般 MP4） ----------
    function mp4U32(b, p) { return ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0; }
    function mp4I32(b, p) { return mp4U32(b, p) | 0; }
    function mp4Type(b, p) { return String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]); }
    function mp4Box(type, ...payloads) {
      const body = concatBytes(payloads);
      const out = new Uint8Array(8 + body.length);
      const dv = new DataView(out.buffer);
      dv.setUint32(0, out.length);
      for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
      out.set(body, 8);
      return out;
    }
    function mp4U32Arr(values) {
      const out = new Uint8Array(values.length * 4);
      const dv = new DataView(out.buffer);
      values.forEach((v, i) => dv.setUint32(i * 4, v >>> 0));
      return out;
    }
    function mp4FullBox(type, version, flags, ...payloads) {
      return mp4Box(type, new Uint8Array([version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255]), ...payloads);
    }

    function mp4ParseBoxes(b, start, end) {
      const list = [];
      let p = start;
      while (p + 8 <= end) {
        let size = mp4U32(b, p);
        const type = mp4Type(b, p + 4);
        let hdr = 8;
        if (size === 1) { size = mp4U32(b, p + 8) * 4294967296 + mp4U32(b, p + 12); hdr = 16; }
        else if (size === 0) size = end - p;
        if (size < hdr || p + size > end) { size = Math.min(size, end - p); if (size < hdr) break; }
        list.push({ type, start: p, end: p + size, dataStart: p + hdr });
        p += size;
      }
      return list;
    }

    function remuxFmp4(bytes) {
      const top = mp4ParseBoxes(bytes, 0, bytes.length);
      const ftyp = top.find((x) => x.type === 'ftyp');
      const moov = top.find((x) => x.type === 'moov');
      if (!moov) throw new Error('找不到 moov');
      if (!top.some((x) => x.type === 'moof')) throw new Error('不是分段式 MP4');

      // --- 解析 moov ---
      const moovKids = mp4ParseBoxes(bytes, moov.dataStart, moov.end);
      const mvhd = moovKids.find((x) => x.type === 'mvhd');
      const mvhdVer = bytes[mvhd.dataStart];
      const movieTimescale = mp4U32(bytes, mvhd.dataStart + (mvhdVer === 1 ? 20 : 12));
      const tracks = {}; // trackId -> info
      const trakBoxes = [];
      for (const trak of moovKids.filter((x) => x.type === 'trak')) {
        const kids = mp4ParseBoxes(bytes, trak.dataStart, trak.end);
        const tkhd = kids.find((x) => x.type === 'tkhd');
        const tVer = bytes[tkhd.dataStart];
        const id = mp4U32(bytes, tkhd.dataStart + (tVer === 1 ? 20 : 12));
        const mdia = kids.find((x) => x.type === 'mdia');
        const mKids = mp4ParseBoxes(bytes, mdia.dataStart, mdia.end);
        const mdhd = mKids.find((x) => x.type === 'mdhd');
        const mdVer = bytes[mdhd.dataStart];
        const timescale = mp4U32(bytes, mdhd.dataStart + (mdVer === 1 ? 20 : 12));
        const hdlr = mKids.find((x) => x.type === 'hdlr');
        const minf = mKids.find((x) => x.type === 'minf');
        const minfKids = mp4ParseBoxes(bytes, minf.dataStart, minf.end);
        const stbl = minfKids.find((x) => x.type === 'stbl');
        const stblKids = mp4ParseBoxes(bytes, stbl.dataStart, stbl.end);
        const stsd = stblKids.find((x) => x.type === 'stsd');
        const handler = mp4Type(bytes, hdlr.dataStart + 8);
        tracks[id] = {
          id, trak, kids, tkhd, tVer, mdia, mKids, mdhd, mdVer, timescale, minf, minfKids, stbl, stsd,
          isVideo: handler === 'vide', samples: [], chunks: [], trexDefaults: { dur: 0, size: 0, flags: 0 }
        };
        trakBoxes.push(tracks[id]);
      }
      const mvex = moovKids.find((x) => x.type === 'mvex');
      if (mvex) {
        for (const trex of mp4ParseBoxes(bytes, mvex.dataStart, mvex.end).filter((x) => x.type === 'trex')) {
          const tid = mp4U32(bytes, trex.dataStart + 4);
          if (tracks[tid]) {
            tracks[tid].trexDefaults = {
              dur: mp4U32(bytes, trex.dataStart + 12),
              size: mp4U32(bytes, trex.dataStart + 16),
              flags: mp4U32(bytes, trex.dataStart + 20)
            };
          }
        }
      }

      // --- 解析所有 moof/traf/trun，收集樣本 ---
      const dataOrder = []; // {start, length}
      let newDataLen = 0;
      for (const box of top) {
        if (box.type !== 'moof') continue;
        const moofKids = mp4ParseBoxes(bytes, box.dataStart, box.end);
        for (const traf of moofKids.filter((x) => x.type === 'traf')) {
          const tKids = mp4ParseBoxes(bytes, traf.dataStart, traf.end);
          const tfhd = tKids.find((x) => x.type === 'tfhd');
          const tfhdFlags = mp4U32(bytes, tfhd.dataStart) & 0xFFFFFF;
          const trackId = mp4U32(bytes, tfhd.dataStart + 4);
          const tr = tracks[trackId];
          if (!tr) continue;
          let p = tfhd.dataStart + 8;
          let baseOffset = box.start;
          if (tfhdFlags & 0x1) { baseOffset = mp4U32(bytes, p) * 4294967296 + mp4U32(bytes, p + 4); p += 8; }
          if (tfhdFlags & 0x2) p += 4;
          let defDur = tr.trexDefaults.dur, defSize = tr.trexDefaults.size, defFlags = tr.trexDefaults.flags;
          if (tfhdFlags & 0x8) { defDur = mp4U32(bytes, p); p += 4; }
          if (tfhdFlags & 0x10) { defSize = mp4U32(bytes, p); p += 4; }
          if (tfhdFlags & 0x20) { defFlags = mp4U32(bytes, p); p += 4; }

          let runOffsetCursor = null;
          for (const trun of tKids.filter((x) => x.type === 'trun')) {
            const ver = bytes[trun.dataStart];
            const fl = mp4U32(bytes, trun.dataStart) & 0xFFFFFF;
            const count = mp4U32(bytes, trun.dataStart + 4);
            let q = trun.dataStart + 8;
            let dataOffset = null;
            if (fl & 0x1) { dataOffset = mp4I32(bytes, q); q += 4; }
            let firstFlags = null;
            if (fl & 0x4) { firstFlags = mp4U32(bytes, q); q += 4; }
            let cur = dataOffset !== null ? baseOffset + dataOffset : runOffsetCursor;
            if (cur === null) cur = box.end + 8;
            const runStart = cur;
            let runLen = 0, runCount = 0;
            for (let i = 0; i < count; i++) {
              let dur = defDur, size = defSize, flags = defFlags, cto = 0;
              if (fl & 0x100) { dur = mp4U32(bytes, q); q += 4; }
              if (fl & 0x200) { size = mp4U32(bytes, q); q += 4; }
              if (fl & 0x400) { flags = mp4U32(bytes, q); q += 4; }
              if (fl & 0x800) { cto = ver === 0 ? mp4U32(bytes, q) : mp4I32(bytes, q); q += 4; }
              if (i === 0 && firstFlags !== null) flags = firstFlags;
              tr.samples.push({ dur, size, sync: !(flags & 0x10000), cto });
              cur += size; runLen += size; runCount++;
            }
            runOffsetCursor = cur;
            if (runLen > 0) {
              tr.chunks.push({ count: runCount, srcStart: runStart, len: runLen });
              dataOrder.push({ start: runStart, length: runLen, track: tr, chunkIndex: tr.chunks.length - 1 });
              newDataLen += runLen;
            }
          }
        }
      }
      if (dataOrder.length === 0) throw new Error('沒有樣本資料');

      // --- 建立新 moov（需要 mdat 起點，所以先算出大小再填 stco） ---
      const buildMoov = (mdatDataStart) => {
        // 依 dataOrder 分配 chunk 偏移
        let cursor = mdatDataStart;
        for (const d of dataOrder) { d.track.chunks[d.chunkIndex].newOffset = cursor; cursor += d.length; }

        let maxMovieDur = 0;
        const newTraks = trakBoxes.map((tr) => {
          const total = tr.samples.reduce((s, x) => s + x.dur, 0);
          const movieDur = Math.round(total * movieTimescale / tr.timescale);
          maxMovieDur = Math.max(maxMovieDur, movieDur);

          // stts
          const stts = [];
          for (const s of tr.samples) {
            const last = stts[stts.length - 1];
            if (last && last[1] === s.dur) last[0]++; else stts.push([1, s.dur]);
          }
          const sttsBox = mp4FullBox('stts', 0, 0, mp4U32Arr([stts.length]), mp4U32Arr(stts.flat()));
          // stsc
          const stsc = [];
          tr.chunks.forEach((c, i) => {
            const last = stsc[stsc.length - 1];
            if (!last || last[1] !== c.count) stsc.push([i + 1, c.count, 1]);
          });
          const stscBox = mp4FullBox('stsc', 0, 0, mp4U32Arr([stsc.length]), mp4U32Arr(stsc.flat()));
          const stszBox = mp4FullBox('stsz', 0, 0, mp4U32Arr([0, tr.samples.length]), mp4U32Arr(tr.samples.map((s) => s.size)));
          const stcoBox = mp4FullBox('stco', 0, 0, mp4U32Arr([tr.chunks.length]), mp4U32Arr(tr.chunks.map((c) => c.newOffset)));
          const extra = [];
          if (tr.isVideo && tr.samples.some((s) => !s.sync)) {
            const syncIdx = [];
            tr.samples.forEach((s, i) => { if (s.sync) syncIdx.push(i + 1); });
            extra.push(mp4FullBox('stss', 0, 0, mp4U32Arr([syncIdx.length]), mp4U32Arr(syncIdx)));
          }
          if (tr.samples.some((s) => s.cto !== 0)) {
            const hasNeg = tr.samples.some((s) => s.cto < 0);
            const ctts = [];
            for (const s of tr.samples) {
              const last = ctts[ctts.length - 1];
              if (last && last[1] === s.cto) last[0]++; else ctts.push([1, s.cto]);
            }
            extra.push(mp4FullBox('ctts', hasNeg ? 1 : 0, 0, mp4U32Arr([ctts.length]), mp4U32Arr(ctts.flat())));
          }
          const stblNew = mp4Box('stbl', bytes.subarray(tr.stsd.start, tr.stsd.end), sttsBox, ...extra, stscBox, stszBox, stcoBox);

          // 重建 minf / mdia / trak，並修正 duration
          const minfParts = tr.minfKids.filter((x) => x.type !== 'stbl').map((x) => bytes.slice(x.start, x.end));
          const minfNew = mp4Box('minf', ...minfParts, stblNew);

          const mdhdCopy = bytes.slice(tr.mdhd.start, tr.mdhd.end);
          const mdDv = new DataView(mdhdCopy.buffer);
          if (tr.mdVer === 1) { mdDv.setUint32(8 + 24, Math.floor(total / 4294967296)); mdDv.setUint32(8 + 28, total >>> 0); }
          else mdDv.setUint32(8 + 16, total >>> 0);
          const mdiaParts = tr.mKids.map((x) => {
            if (x.type === 'minf') return minfNew;
            if (x.type === 'mdhd') return mdhdCopy;
            return bytes.slice(x.start, x.end);
          });
          const mdiaNew = mp4Box('mdia', ...mdiaParts);

          const tkhdCopy = bytes.slice(tr.tkhd.start, tr.tkhd.end);
          const tkDv = new DataView(tkhdCopy.buffer);
          if (tr.tVer === 1) { tkDv.setUint32(8 + 28, Math.floor(movieDur / 4294967296)); tkDv.setUint32(8 + 32, movieDur >>> 0); }
          else tkDv.setUint32(8 + 20, movieDur >>> 0);
          const trakParts = tr.kids.map((x) => {
            if (x.type === 'mdia') return mdiaNew;
            if (x.type === 'tkhd') return tkhdCopy;
            if (x.type === 'edts') return null;
            return bytes.slice(x.start, x.end);
          }).filter(Boolean);
          return mp4Box('trak', ...trakParts);
        });

        const mvhdCopy = bytes.slice(mvhd.start, mvhd.end);
        const mvDv = new DataView(mvhdCopy.buffer);
        if (mvhdVer === 1) { mvDv.setUint32(8 + 24, Math.floor(maxMovieDur / 4294967296)); mvDv.setUint32(8 + 28, maxMovieDur >>> 0); }
        else mvDv.setUint32(8 + 16, maxMovieDur >>> 0);

        const others = moovKids
          .filter((x) => x.type !== 'mvhd' && x.type !== 'trak' && x.type !== 'mvex')
          .map((x) => bytes.slice(x.start, x.end));
        return mp4Box('moov', mvhdCopy, ...newTraks, ...others);
      };

      const ftypBytes = ftyp ? bytes.subarray(ftyp.start, ftyp.end) : mp4Box('ftyp', new Uint8Array([0x69,0x73,0x6f,0x6d,0,0,2,0,0x69,0x73,0x6f,0x6d,0x6d,0x70,0x34,0x32]));
      const moovSize = buildMoov(0).length; // 先量大小
      const mdatDataStart = ftypBytes.length + moovSize + 8;
      const moovBytes = buildMoov(mdatDataStart);
      const mdatHeader = new Uint8Array(8);
      new DataView(mdatHeader.buffer).setUint32(0, 8 + newDataLen);
      mdatHeader.set([0x6d, 0x64, 0x61, 0x74], 4);
      if (8 + newDataLen > 0xFFFFFFFF) throw new Error('檔案過大');

      const parts = [ftypBytes, moovBytes, mdatHeader];
      for (const d of dataOrder) parts.push(bytes.subarray(d.start, d.start + d.length));
      return parts;
    }

    // ---------- 對外入口 ----------
    // 回傳 { blob, ext }：ext 為「實際容器格式」的副檔名，避免 WebM 被誤標成 .mp4
    async function ensureSeekableVideoBlob(rawBlob, mimeType) {
      const mime = String(mimeType || rawBlob.type || '').toLowerCase();
      const isMp4 = mime.includes('mp4');
      try {
        const bytes = new Uint8Array(await rawBlob.arrayBuffer());
        if (isMp4) {
          const parts = remuxFmp4(bytes);
          return { blob: new Blob(parts, { type: 'video/mp4' }), ext: 'mp4' };
        }
        const parts = remuxWebm(bytes);
        return { blob: new Blob(parts, { type: 'video/webm' }), ext: 'webm' };
      } catch (err) {
        console.warn('重新封裝失敗，使用原始輸出:', err);
        return { blob: rawBlob, ext: isMp4 ? 'mp4' : 'webm' };
      }
    }

