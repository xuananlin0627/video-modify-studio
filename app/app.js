// ===== 事件委派（取代 inline onclick，符合 Chrome 擴充功能 CSP） =====
['click', 'input', 'change'].forEach((type) => {
  document.addEventListener(type, (ev) => {
    const el = ev.target.closest && ev.target.closest(`[data-${type}]`);
    if (!el) return;
    const fn = window[el.dataset[type]];
    if (typeof fn !== 'function') return;
    const args = el.dataset.args ? JSON.parse(el.dataset.args) : [];
    if (type !== 'click') args.push(el.value);
    fn(...args);
  });
});

    // 全域應用程式狀態
    const appState = {
      mode: 'speed',
      // 單段加速
      speed: 2.0,
      speedFile: null,
      speedSourceUrl: null,
      speedDuration: 0,
      speedWidth: 1280,
      speedHeight: 720,
      speedResultBlob: null,
      speedResultUrl: null,
      speedResultExt: 'mp4',
      speedCancelRequested: false,
      speedIsProcessing: false,
      // 多段合併
      mergeClips: [],
      mergeResultBlob: null,
      mergeResultUrl: null,
      mergeResultExt: 'mp4',
      mergeCancelRequested: false,
      mergeIsProcessing: false,
      // 單一裁切
      trimFile: null,
      trimSourceUrl: null,
      trimDuration: 0,
      trimWidth: 1280,
      trimHeight: 720,
      trimSegments: []
    };

    // 顯示全域訊息列
    function showBanner(message, type = 'info') {
      const banner = document.getElementById('globalBanner');
      const textEl = document.getElementById('globalBannerText');
      if (!banner || !textEl) return;

      banner.className = 'mt-5 rounded-xl border px-4 py-3 text-sm flex items-start justify-between gap-3';
      if (type === 'error') {
        banner.classList.add('bg-rose-950/70', 'border-rose-500/40', 'text-rose-200');
      } else if (type === 'success') {
        banner.classList.add('bg-emerald-950/70', 'border-emerald-500/40', 'text-emerald-200');
      } else {
        banner.classList.add('bg-indigo-950/70', 'border-indigo-500/40', 'text-indigo-200');
      }
      textEl.textContent = message;
      banner.classList.remove('hidden');
    }

    function hideBanner() {
      const banner = document.getElementById('globalBanner');
      if (banner) banner.classList.add('hidden');
    }

    function formatBytes(bytes) {
      if (!bytes || bytes <= 0) return '0 B';
      const units = ['B', 'KB', 'MB', 'GB'];
      const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
      return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
    }

    function formatSeconds(sec) {
      if (!Number.isFinite(sec) || sec <= 0) return '00:00';
      const total = Math.floor(sec);
      const mins = Math.floor(total / 60);
      const rem = total % 60;
      return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
    }

    function escapeHtml(str) {
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    // 切換工作模式分頁
    function switchMode(mode) {
      appState.mode = mode;
      const tabs = {
        speed: document.getElementById('tabSpeed'),
        merge: document.getElementById('tabMerge'),
        trim: document.getElementById('tabTrim')
      };
      const panels = {
        speed: document.getElementById('panelSpeed'),
        merge: document.getElementById('panelMerge'),
        trim: document.getElementById('panelTrim')
      };

      Object.keys(tabs).forEach((key) => {
        const active = key === mode;
        if (tabs[key]) {
          tabs[key].className = active
            ? 'px-3.5 py-2 rounded-lg text-sm font-semibold transition bg-indigo-600 text-white shadow'
            : 'px-3.5 py-2 rounded-lg text-sm font-semibold transition text-slate-300 hover:text-white hover:bg-slate-800';
        }
        if (panels[key]) {
          panels[key].classList.toggle('hidden', !active);
        }
      });
    }

    // 依解析度、FPS 與倍率動態計算合理位元率
    function calculateSmartBitrate(width, height, fps, speedFactor = 1) {
      const pixels = Math.max(1280 * 720, (width || 1280) * (height || 720));
      const scale = pixels / (1920 * 1080);
      const fpsFactor = Math.max(0.75, Math.min(1.5, (fps || 24) / 30));
      const speedBoost = speedFactor > 1.5 ? 1.15 : 1.0;
      const bps = Math.round(2_400_000 * scale * fpsFactor * speedBoost);
      return Math.max(1_200_000, Math.min(6_500_000, bps));
    }

    function pickSupportedMimeType(preferExt) {
      const hasMR = typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function';
      const mp4Candidates = [
        'video/mp4;codecs=avc1.640028,mp4a.40.2',
        'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
        'video/mp4;codecs=avc1,mp4a.40.2',
        'video/mp4;codecs=avc1',
        'video/mp4'
      ];
      const webmCandidates = [
        'video/webm;codecs=vp9,opus',
        'video/webm;codecs=vp8,opus',
        'video/webm;codecs=vp9',
        'video/webm;codecs=vp8',
        'video/webm'
      ];
      if (!hasMR) return 'video/webm';
      if (preferExt === 'mp4') {
        for (const mime of mp4Candidates) if (MediaRecorder.isTypeSupported(mime)) return mime;
      }
      for (const mime of webmCandidates) if (MediaRecorder.isTypeSupported(mime)) return mime;
      return 'video/webm';
    }

    function notifyExtFallback(wanted, actual) {
      if (wanted !== actual) {
        showBanner('此瀏覽器無法直接輸出 MP4，已改存為 .webm（內容為 WebM，避免副檔名與格式不符導致無法拖曳）。建議使用 Chrome 126+ / Edge / Safari 以取得真正的 MP4。', 'info');
      }
    }

    // ==================== 單段加速邏輯 ====================
    function setSpeed(val) {
      const parsed = Math.max(0.5, Math.min(4.0, Number(val) || 2.0));
      const rounded = Math.round(parsed * 100) / 100;
      appState.speed = rounded;

      const label = document.getElementById('speedValueLabel');
      const slider = document.getElementById('speedRangeInput');
      const est = document.getElementById('speedDurationEstimate');

      if (label) label.textContent = `${rounded.toFixed(2)}x`;
      if (slider && Math.abs(Number(slider.value) - rounded) > 0.01) {
        slider.value = String(rounded);
      }
      if (est) {
        if (appState.speedDuration > 0) {
          est.textContent = `預估時長：${formatSeconds(appState.speedDuration / rounded)}`;
        } else {
          est.textContent = '預估時長：--';
        }
      }

      document.querySelectorAll('.speed-preset-btn').forEach((btn) => {
        const preset = Number(btn.getAttribute('data-speed-preset'));
        const isMatch = Math.abs(preset - rounded) < 0.02;
        btn.className = isMatch
          ? 'speed-preset-btn py-2 rounded-lg text-xs font-semibold border border-indigo-400 bg-indigo-600 text-white transition'
          : 'speed-preset-btn py-2 rounded-lg text-xs font-semibold border border-slate-700 bg-slate-800/70 text-slate-200 hover:bg-slate-700 transition';
      });
    }

    function cleanupSpeedResult() {
      if (appState.speedResultUrl) {
        URL.revokeObjectURL(appState.speedResultUrl);
        appState.speedResultUrl = null;
      }
      appState.speedResultBlob = null;
      const dlBtn = document.getElementById('speedDownloadBtn');
      const badge = document.getElementById('speedResultBadge');
      const resVideo = document.getElementById('speedResultVideo');
      if (dlBtn) dlBtn.disabled = true;
      if (badge) {
        badge.textContent = '尚未產生';
        badge.className = 'text-xs px-2.5 py-1 rounded-full bg-slate-800 text-slate-400';
      }
      if (resVideo) {
        resVideo.removeAttribute('src');
        resVideo.load();
      }
    }

    function handleSpeedFileChange(e) {
      const file = e.target.files && e.target.files[0];
      if (!file) return;

      cleanupSpeedResult();
      if (appState.speedSourceUrl) {
        URL.revokeObjectURL(appState.speedSourceUrl);
      }

      appState.speedFile = file;
      const url = URL.createObjectURL(file);
      appState.speedSourceUrl = url;

      const srcVideo = document.getElementById('speedSourceVideo');
      const metaBox = document.getElementById('speedSourceMeta');
      const origDurEl = document.getElementById('speedOriginalDuration');
      const startBtn = document.getElementById('speedStartBtn');

      if (srcVideo) {
        srcVideo.src = url;
        srcVideo.onloadedmetadata = () => {
          appState.speedDuration = Number.isFinite(srcVideo.duration) ? srcVideo.duration : 0;
          appState.speedWidth = srcVideo.videoWidth || 1280;
          appState.speedHeight = srcVideo.videoHeight || 720;
          if (origDurEl) origDurEl.textContent = formatSeconds(appState.speedDuration);
          if (metaBox) {
            metaBox.innerHTML = `
              <div>檔名：${escapeHtml(file.name)}</div>
              <div>大小：${formatBytes(file.size)}・解析度：${appState.speedWidth}×${appState.speedHeight}・時長：${formatSeconds(appState.speedDuration)}</div>
            `;
            metaBox.classList.remove('hidden');
          }
          setSpeed(appState.speed);
          if (startBtn) startBtn.disabled = false;
        };
      }
    }

    function cancelSpeedProcessing() {
      if (appState.speedIsProcessing) {
        appState.speedCancelRequested = true;
        showBanner('正在取消倍速處理...', 'info');
      }
    }

    function setSpeedProgress(pct, label) {
      const box = document.getElementById('speedProgressBox');
      const bar = document.getElementById('speedProgressBar');
      const pctEl = document.getElementById('speedProgressPct');
      const txtEl = document.getElementById('speedProgressText');
      if (box) box.classList.remove('hidden');
      if (bar) bar.style.width = `${Math.max(0, Math.min(100, pct))}%`;
      if (pctEl) pctEl.textContent = `${Math.round(Math.max(0, Math.min(100, pct)))}%`;
      if (txtEl && label) txtEl.textContent = label;
    }

    // 執行單段倍速處理並確保尾段完整 flush
    async function processSpeedUpVideo() {
      if (!appState.speedFile || appState.speedIsProcessing) return;

      hideBanner();
      cleanupSpeedResult();
      appState.speedIsProcessing = true;
      appState.speedCancelRequested = false;

      const startBtn = document.getElementById('speedStartBtn');
      const cancelBtn = document.getElementById('speedCancelBtn');
      if (startBtn) startBtn.disabled = true;
      if (cancelBtn) cancelBtn.disabled = false;

      const fps = Number(document.getElementById('speedFpsSelect')?.value || 24);
      const ext = document.getElementById('speedExtSelect')?.value || 'mp4';
      const wantAudio = Boolean(document.getElementById('speedIncludeAudio')?.checked);
      const speed = appState.speed;

      const workVideo = document.createElement('video');
      workVideo.src = appState.speedSourceUrl;
      workVideo.muted = true;
      workVideo.playsInline = true;
      workVideo.crossOrigin = 'anonymous';

      let recorder = null;
      let stream = null;

      try {
        await new Promise((resolve, reject) => {
          workVideo.onloadedmetadata = () => resolve();
          workVideo.onerror = () => reject(new Error('無法載入來源影片進行處理'));
        });

        const duration = Number.isFinite(workVideo.duration) && workVideo.duration > 0 ? workVideo.duration : 1;
        const width = workVideo.videoWidth || 1280;
        const height = workVideo.videoHeight || 720;

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d', { alpha: false });

        const canvasStream = canvas.captureStream(fps);
        const tracks = [...canvasStream.getVideoTracks()];

        if (wantAudio && typeof workVideo.captureStream === 'function') {
          try {
            const srcStream = workVideo.captureStream();
            const audioTracks = srcStream.getAudioTracks();
            if (audioTracks.length > 0) {
              tracks.push(...audioTracks);
            }
          } catch (audioErr) {
            console.warn('音訊串流擷取略過:', audioErr);
          }
        }

        stream = new MediaStream(tracks);
        const mimeType = pickSupportedMimeType(ext);
        const bitrate = calculateSmartBitrate(width, height, fps, speed);
        recorder = new MediaRecorder(stream, {
          mimeType,
          videoBitsPerSecond: bitrate
        });

        const chunks = [];
        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) {
            chunks.push(ev.data);
          }
        };

        const recorderStopped = new Promise((resolve) => {
          recorder.onstop = () => resolve();
        });

        workVideo.playbackRate = speed;
        recorder.start(100);
        const wallStart = performance.now();

        await workVideo.play();
        setSpeedProgress(5, `正在以 ${speed.toFixed(2)}x 處理中...`);

        await new Promise((resolve, reject) => {
          let finished = false;
          const finishLoop = () => {
            if (finished) return;
            finished = true;
            resolve();
          };

          const drawFrame = () => {
            if (finished) return;
            if (appState.speedCancelRequested) {
              reject(new Error('CANCELLED'));
              return;
            }
            if (workVideo.readyState >= 2) {
              ctx.drawImage(workVideo, 0, 0, width, height);
            }
            const pct = Math.min(96, (workVideo.currentTime / duration) * 96);
            setSpeedProgress(pct, `正在以 ${speed.toFixed(2)}x 處理中...`);

            if (workVideo.ended || workVideo.currentTime >= duration - 0.03) {
              ctx.drawImage(workVideo, 0, 0, width, height);
              finishLoop();
              return;
            }
            requestAnimationFrame(drawFrame);
          };

          workVideo.onended = () => {
            ctx.drawImage(workVideo, 0, 0, width, height);
            finishLoop();
          };

          requestAnimationFrame(drawFrame);
        });

        // 確保尾段資料完整 flush
        setSpeedProgress(98, '正在完成尾段封裝與索引...');
        try {
          if (typeof recorder.requestData === 'function' && recorder.state === 'recording') {
            recorder.requestData();
          }
        } catch (_) {}
        await new Promise((r) => setTimeout(r, 180));
        if (recorder.state !== 'inactive') {
          recorder.stop();
        }
        await recorderStopped;

        const rawBlob = new Blob(chunks, { type: recorder.mimeType || mimeType });
        setSpeedProgress(99, '正在重建時間軸索引...');
        const fixed = await ensureSeekableVideoBlob(rawBlob, recorder.mimeType || mimeType);
        const seekableBlob = fixed.blob;
        notifyExtFallback(ext, fixed.ext);

        appState.speedResultBlob = seekableBlob;
        appState.speedResultExt = fixed.ext;
        if (appState.speedResultUrl) URL.revokeObjectURL(appState.speedResultUrl);
        appState.speedResultUrl = URL.createObjectURL(seekableBlob);

        const resVideo = document.getElementById('speedResultVideo');
        const dlBtn = document.getElementById('speedDownloadBtn');
        const badge = document.getElementById('speedResultBadge');
        const sizeNote = document.getElementById('speedSizeNote');

        if (resVideo) {
          resVideo.src = appState.speedResultUrl;
          resVideo.load();
        }
        if (dlBtn) dlBtn.disabled = false;
        if (badge) {
          badge.textContent = `${speed.toFixed(2)}x 完成・${formatBytes(seekableBlob.size)}`;
          badge.className = 'text-xs px-2.5 py-1 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30';
        }
        if (sizeNote) {
          sizeNote.textContent = `原檔大小：${formatBytes(appState.speedFile.size)} → 輸出大小：${formatBytes(seekableBlob.size)}（已重建時間軸索引，可拖曳跳轉）。`;
        }

        setSpeedProgress(100, '處理完成');
        showBanner(`單段 ${speed.toFixed(2)}x 影片處理完成！`, 'success');
      } catch (err) {
        if (err && err.message === 'CANCELLED') {
          showBanner('已取消單段倍速處理。', 'info');
        } else {
          console.error(err);
          showBanner(`倍速處理失敗：${err && err.message ? err.message : '未知錯誤'}`, 'error');
        }
      } finally {
        try {
          workVideo.pause();
          workVideo.removeAttribute('src');
          workVideo.load();
        } catch (_) {}
        if (stream) {
          stream.getTracks().forEach((t) => {
            try { t.stop(); } catch (_) {}
          });
        }
        appState.speedIsProcessing = false;
        appState.speedCancelRequested = false;
        if (startBtn) startBtn.disabled = !appState.speedFile;
        if (cancelBtn) cancelBtn.disabled = true;
      }
    }

    function downloadSpeedResult() {
      if (!appState.speedResultBlob || !appState.speedResultUrl) return;
      const baseName = (appState.speedFile?.name || 'video').replace(/\.[^/.]+$/, '');
      const a = document.createElement('a');
      a.href = appState.speedResultUrl;
      a.download = `${baseName}_${appState.speed.toFixed(2)}x.${appState.speedResultExt}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
    }

    // ==================== 多段合併邏輯 ====================
    function inspectVideoClip(file) {
      return new Promise((resolve) => {
        const url = URL.createObjectURL(file);
        const vid = document.createElement('video');
        vid.preload = 'metadata';
        vid.playsInline = true;
        vid.src = url;
        vid.onloadedmetadata = () => {
          const info = {
            id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            file,
            url,
            name: file.name,
            duration: Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : 1,
            width: vid.videoWidth || 1280,
            height: vid.videoHeight || 720,
            speed: 1.0
          };
          resolve(info);
        };
        vid.onerror = () => {
          resolve({
            id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            file,
            url,
            name: file.name,
            duration: 1,
            width: 1280,
            height: 720,
            speed: 1.0
          });
        };
      });
    }

    function cleanupMergeResult() {
      if (appState.mergeResultUrl) {
        URL.revokeObjectURL(appState.mergeResultUrl);
        appState.mergeResultUrl = null;
      }
      appState.mergeResultBlob = null;
      const dlBtn = document.getElementById('mergeDownloadBtn');
      const resVideo = document.getElementById('mergeResultVideo');
      if (dlBtn) dlBtn.disabled = true;
      if (resVideo) {
        resVideo.removeAttribute('src');
        resVideo.load();
      }
    }

    function updateMergeSummary() {
      const summary = document.getElementById('mergeSummaryText');
      const startBtn = document.getElementById('mergeStartBtn');
      const totalSec = appState.mergeClips.reduce(
        (sum, c) => sum + c.duration / Math.max(0.5, c.speed || 1.0),
        0
      );
      if (summary) {
        summary.textContent = `目前已選 ${appState.mergeClips.length} 段影片・預估總時長 ${formatSeconds(totalSec)}`;
      }
      if (startBtn) {
        startBtn.disabled = appState.mergeClips.length < 2 || appState.mergeIsProcessing;
      }
    }

    function renderMergeClipList() {
      const listEl = document.getElementById('mergeClipList');
      if (!listEl) return;

      if (appState.mergeClips.length === 0) {
        listEl.innerHTML = `
          <div class="rounded-xl bg-slate-950/70 border border-slate-800 p-4 text-center text-xs text-slate-400">
            尚未加入影片，請先選擇兩段以上的影片進行合併。
          </div>
        `;
        updateMergeSummary();
        return;
      }

      listEl.innerHTML = appState.mergeClips
        .map((clip, idx) => `
          <div class="merge-item rounded-xl bg-slate-950/80 border border-slate-800 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <div class="min-w-0">
              <div class="text-xs font-semibold text-white truncate">${idx + 1}. ${escapeHtml(clip.name)}</div>
              <div class="text-[11px] text-slate-400">${clip.width}×${clip.height}・原時長 ${formatSeconds(clip.duration)}</div>
            </div>
            <div class="flex items-center gap-2 shrink-0">
              <label class="text-[11px] text-slate-400">倍速</label>
              <select data-change="updateMergeClipSpeed" data-args='["${clip.id}"]' class="rounded-lg bg-slate-900 border border-slate-700 px-2 py-1 text-xs text-slate-100">
                <option value="0.75" ${clip.speed === 0.75 ? 'selected' : ''}>0.75x</option>
                <option value="1" ${clip.speed === 1 ? 'selected' : ''}>1.0x</option>
                <option value="1.25" ${clip.speed === 1.25 ? 'selected' : ''}>1.25x</option>
                <option value="1.5" ${clip.speed === 1.5 ? 'selected' : ''}>1.5x</option>
                <option value="2" ${clip.speed === 2 ? 'selected' : ''}>2.0x</option>
              </select>
              <button type="button" data-click="moveMergeClip" data-args='[${idx}, -1]' ${idx === 0 ? 'disabled' : ''} class="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-30 text-xs">↑</button>
              <button type="button" data-click="moveMergeClip" data-args='[${idx}, 1]' ${idx === appState.mergeClips.length - 1 ? 'disabled' : ''} class="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 disabled:opacity-30 text-xs">↓</button>
              <button type="button" data-click="removeMergeClip" data-args='["${clip.id}"]' class="px-2 py-1 rounded bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 text-xs">移除</button>
            </div>
          </div>
        `)
        .join('');

      updateMergeSummary();
    }

    async function handleMergeFilesAdded(fileList) {
      if (!fileList || fileList.length === 0) return;
      cleanupMergeResult();
      const files = Array.from(fileList);
      for (const f of files) {
        const inspected = await inspectVideoClip(f);
        appState.mergeClips.push(inspected);
      }
      renderMergeClipList();
    }

    function updateMergeClipSpeed(id, val) {
      const target = appState.mergeClips.find((c) => c.id === id);
      if (target) {
        target.speed = Number(val) || 1.0;
        updateMergeSummary();
      }
    }

    function moveMergeClip(index, delta) {
      const next = index + delta;
      if (next < 0 || next >= appState.mergeClips.length) return;
      const temp = appState.mergeClips[index];
      appState.mergeClips[index] = appState.mergeClips[next];
      appState.mergeClips[next] = temp;
      renderMergeClipList();
    }

    function removeMergeClip(id) {
      const idx = appState.mergeClips.findIndex((c) => c.id === id);
      if (idx !== -1) {
        try { URL.revokeObjectURL(appState.mergeClips[idx].url); } catch (_) {}
        appState.mergeClips.splice(idx, 1);
        renderMergeClipList();
      }
    }

    function clearMergeClips() {
      for (const c of appState.mergeClips) {
        try { URL.revokeObjectURL(c.url); } catch (_) {}
      }
      appState.mergeClips = [];
      cleanupMergeResult();
      renderMergeClipList();
    }

    function cancelMergeProcessing() {
      if (appState.mergeIsProcessing) {
        appState.mergeCancelRequested = true;
        showBanner('正在取消多段合併...', 'info');
      }
    }

    function setMergeProgress(pct, label) {
      const box = document.getElementById('mergeProgressBox');
      const bar = document.getElementById('mergeProgressBar');
      const pctEl = document.getElementById('mergeProgressPct');
      const txtEl = document.getElementById('mergeProgressText');
      if (box) box.classList.remove('hidden');
      if (bar) bar.style.width = `${Math.max(0, Math.min(100, pct))}%`;
      if (pctEl) pctEl.textContent = `${Math.round(Math.max(0, Math.min(100, pct)))}%`;
      if (txtEl && label) txtEl.textContent = label;
    }

    // 多段影片合併
    async function processMergeVideos() {
      if (appState.mergeClips.length < 2 || appState.mergeIsProcessing) return;

      hideBanner();
      cleanupMergeResult();
      appState.mergeIsProcessing = true;
      appState.mergeCancelRequested = false;

      const startBtn = document.getElementById('mergeStartBtn');
      const cancelBtn = document.getElementById('mergeCancelBtn');
      if (startBtn) startBtn.disabled = true;
      if (cancelBtn) cancelBtn.disabled = false;

      const fps = Number(document.getElementById('mergeFpsSelect')?.value || 24);
      const ext = document.getElementById('mergeExtSelect')?.value || 'mp4';

      const width = Math.max(...appState.mergeClips.map((c) => c.width || 1280), 1280);
      const height = Math.max(...appState.mergeClips.map((c) => c.height || 720), 720);

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { alpha: false });

      const stream = canvas.captureStream(fps);
      const mimeType = pickSupportedMimeType(ext);
      const bitrate = calculateSmartBitrate(width, height, fps, 1.0);
      const recorder = new MediaRecorder(stream, {
        mimeType,
        videoBitsPerSecond: bitrate
      });

      const chunks = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunks.push(ev.data);
      };

      const recorderStopped = new Promise((resolve) => {
        recorder.onstop = () => resolve();
      });

      try {
        recorder.start(100);
        const wallStart = performance.now();

        for (let i = 0; i < appState.mergeClips.length; i++) {
          if (appState.mergeCancelRequested) {
            throw new Error('CANCELLED');
          }
          const clip = appState.mergeClips[i];
          const vid = document.createElement('video');
          vid.src = clip.url;
          vid.muted = true;
          vid.playsInline = true;

          await new Promise((resolve, reject) => {
            vid.onloadedmetadata = () => resolve();
            vid.onerror = () => reject(new Error(`無法載入第 ${i + 1} 段影片：${clip.name}`));
          });

          const clipDur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : clip.duration;
          vid.playbackRate = clip.speed || 1.0;
          await vid.play();

          await new Promise((resolve, reject) => {
            let done = false;
            const endClip = () => {
              if (done) return;
              done = true;
              resolve();
            };

            const drawStep = () => {
              if (done) return;
              if (appState.mergeCancelRequested) {
                reject(new Error('CANCELLED'));
                return;
              }
              ctx.fillStyle = '#000000';
              ctx.fillRect(0, 0, width, height);
              if (vid.readyState >= 2) {
                const vw = vid.videoWidth || width;
                const vh = vid.videoHeight || height;
                const scale = Math.min(width / vw, height / vh);
                const dw = vw * scale;
                const dh = vh * scale;
                const dx = (width - dw) / 2;
                const dy = (height - dh) / 2;
                ctx.drawImage(vid, dx, dy, dw, dh);
              }

              const clipProgress = Math.min(1, vid.currentTime / clipDur);
              const overallPct = Math.min(96, ((i + clipProgress) / appState.mergeClips.length) * 96);
              setMergeProgress(overallPct, `正在合併第 ${i + 1} / ${appState.mergeClips.length} 段：${clip.name}`);

              if (vid.ended || vid.currentTime >= clipDur - 0.03) {
                endClip();
                return;
              }
              requestAnimationFrame(drawStep);
            };

            vid.onended = () => endClip();
            requestAnimationFrame(drawStep);
          });

          try {
            vid.pause();
            vid.removeAttribute('src');
            vid.load();
          } catch (_) {}
        }

        setMergeProgress(98, '正在完成尾段封裝與時間軸索引...');
        try {
          if (typeof recorder.requestData === 'function' && recorder.state === 'recording') {
            recorder.requestData();
          }
        } catch (_) {}
        await new Promise((r) => setTimeout(r, 180));
        if (recorder.state !== 'inactive') {
          recorder.stop();
        }
        await recorderStopped;

        const rawBlob = new Blob(chunks, { type: recorder.mimeType || mimeType });
        setMergeProgress(99, '正在重建時間軸索引...');
        const fixed = await ensureSeekableVideoBlob(rawBlob, recorder.mimeType || mimeType);
        const seekableBlob = fixed.blob;
        notifyExtFallback(ext, fixed.ext);

        appState.mergeResultBlob = seekableBlob;
        appState.mergeResultExt = fixed.ext;
        if (appState.mergeResultUrl) URL.revokeObjectURL(appState.mergeResultUrl);
        appState.mergeResultUrl = URL.createObjectURL(seekableBlob);

        const resVideo = document.getElementById('mergeResultVideo');
        const dlBtn = document.getElementById('mergeDownloadBtn');
        if (resVideo) {
          resVideo.src = appState.mergeResultUrl;
          resVideo.load();
        }
        if (dlBtn) dlBtn.disabled = false;

        setMergeProgress(100, '多段合併完成');
        showBanner('多段影片合併完成！', 'success');
      } catch (err) {
        if (err && err.message === 'CANCELLED') {
          showBanner('已取消多段合併。', 'info');
        } else {
          console.error(err);
          showBanner(`合併失敗：${err && err.message ? err.message : '未知錯誤'}`, 'error');
        }
      } finally {
        stream.getTracks().forEach((t) => {
          try { t.stop(); } catch (_) {}
        });
        appState.mergeIsProcessing = false;
        appState.mergeCancelRequested = false;
        updateMergeSummary();
        if (cancelBtn) cancelBtn.disabled = true;
      }
    }

    function downloadMergeResult() {
      if (!appState.mergeResultBlob || !appState.mergeResultUrl) return;
      const a = document.createElement('a');
      a.href = appState.mergeResultUrl;
      a.download = `merged_videos.${appState.mergeResultExt}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
    }

    // ==================== 單一裁切邏輯 ====================
    function handleTrimFileChange(e) {
      const file = e.target.files && e.target.files[0];
      if (!file) return;

      if (appState.trimSourceUrl) {
        URL.revokeObjectURL(appState.trimSourceUrl);
      }
      appState.trimFile = file;
      const url = URL.createObjectURL(file);
      appState.trimSourceUrl = url;

      const vid = document.getElementById('trimSourceVideo');
      const endInput = document.getElementById('trimEndInput');
      if (vid) {
        vid.src = url;
        vid.onloadedmetadata = () => {
          appState.trimDuration = Number.isFinite(vid.duration) ? vid.duration : 10;
          appState.trimWidth = vid.videoWidth || 1280;
          appState.trimHeight = vid.videoHeight || 720;
          if (endInput) {
            endInput.value = String(Math.min(appState.trimDuration, 5).toFixed(1));
          }
        };
      }
    }

    function captureTrimCurrentTime(which) {
      const vid = document.getElementById('trimSourceVideo');
      if (!vid || !appState.trimFile) return;
      const nowSec = Math.max(0, Math.round((vid.currentTime || 0) * 10) / 10);
      if (which === 'start') {
        const el = document.getElementById('trimStartInput');
        if (el) el.value = String(nowSec);
      } else {
        const el = document.getElementById('trimEndInput');
        if (el) el.value = String(Math.max(nowSec + 0.5, nowSec));
      }
    }

    function addTrimSegment() {
      if (!appState.trimFile || !appState.trimSourceUrl) {
        showBanner('請先選擇要裁切的來源影片。', 'error');
        return;
      }

      const startVal = Number(document.getElementById('trimStartInput')?.value);
      const endVal = Number(document.getElementById('trimEndInput')?.value);

      if (!Number.isFinite(startVal) || !Number.isFinite(endVal) || startVal < 0 || endVal <= startVal) {
        showBanner('請輸入有效的開始與結束秒數（結束秒數需大於開始秒數）。', 'error');
        return;
      }

      const clampedStart = Math.min(startVal, Math.max(0, appState.trimDuration - 0.1));
      const clampedEnd = Math.min(Math.max(clampedStart + 0.1, endVal), appState.trimDuration || endVal);

      appState.trimSegments.push({
        id: `seg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        start: clampedStart,
        end: clampedEnd,
        processing: false,
        blob: null,
        url: null
      });
      renderTrimSegments();
    }

    function deleteTrimSegment(id) {
      const idx = appState.trimSegments.findIndex((s) => s.id === id);
      if (idx === -1) return;
      if (appState.trimSegments[idx].url) {
        try { URL.revokeObjectURL(appState.trimSegments[idx].url); } catch (_) {}
      }
      appState.trimSegments.splice(idx, 1);
      renderTrimSegments();
    }

    function renderTrimSegments() {
      const container = document.getElementById('trimSegmentList');
      if (!container) return;

      if (appState.trimSegments.length === 0) {
        container.innerHTML = `
          <div class="rounded-xl bg-slate-950/70 border border-slate-800 p-4 text-center text-xs text-slate-400">
            尚未新增裁切區間。
          </div>
        `;
        return;
      }

      container.innerHTML = appState.trimSegments
        .map((seg, i) => `
          <div class="rounded-xl bg-slate-950/80 border border-slate-800 p-3.5 space-y-2.5">
            <div class="flex items-center justify-between gap-2">
              <div class="text-xs font-semibold text-white">
                片段 ${i + 1}：${seg.start.toFixed(1)}s ～ ${seg.end.toFixed(1)}s（時長 ${(seg.end - seg.start).toFixed(1)}s）
              </div>
              <div class="flex items-center gap-2">
                <button type="button" data-click="exportTrimSegment" data-args='["${seg.id}"]' ${seg.processing ? 'disabled' : ''} class="px-3 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-xs font-semibold">
                  ${seg.processing ? '處理中...' : '產生片段'}
                </button>
                <button type="button" data-click="downloadTrimSegment" data-args='["${seg.id}"]' ${!seg.url ? 'disabled' : ''} class="px-3 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-800 disabled:text-slate-500 text-white text-xs font-semibold">
                  下載
                </button>
                <button type="button" data-click="deleteTrimSegment" data-args='["${seg.id}"]' class="px-2.5 py-1 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 text-xs">
                  刪除
                </button>
              </div>
            </div>
            ${seg.url ? `<video src="${seg.url}" controls playsinline class="w-full max-h-[180px] rounded-lg bg-black object-contain border border-slate-800"></video>` : ''}
          </div>
        `)
        .join('');
    }

    async function exportTrimSegment(id) {
      const seg = appState.trimSegments.find((s) => s.id === id);
      if (!seg || !appState.trimSourceUrl || seg.processing) return;

      seg.processing = true;
      renderTrimSegments();

      const ext = document.getElementById('trimExtSelect')?.value || 'mp4';
      const fps = 24;
      const width = appState.trimWidth || 1280;
      const height = appState.trimHeight || 720;

      const vid = document.createElement('video');
      vid.src = appState.trimSourceUrl;
      vid.muted = true;
      vid.playsInline = true;

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { alpha: false });

      const stream = canvas.captureStream(fps);
      const mimeType = pickSupportedMimeType(ext);
      const recorder = new MediaRecorder(stream, {
        mimeType,
        videoBitsPerSecond: calculateSmartBitrate(width, height, fps, 1.0)
      });

      const chunks = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunks.push(ev.data);
      };
      const stopped = new Promise((resolve) => {
        recorder.onstop = () => resolve();
      });

      try {
        await new Promise((resolve, reject) => {
          vid.onloadedmetadata = () => resolve();
          vid.onerror = () => reject(new Error('無法載入裁切來源影片'));
        });

        vid.currentTime = seg.start;
        await new Promise((resolve) => {
          vid.onseeked = () => resolve();
        });

        recorder.start(100);
        await vid.play();

        await new Promise((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            resolve();
          };
          const step = () => {
            if (done) return;
            if (vid.readyState >= 2) {
              ctx.drawImage(vid, 0, 0, width, height);
            }
            if (vid.ended || vid.currentTime >= seg.end - 0.02) {
              finish();
              return;
            }
            requestAnimationFrame(step);
          };
          vid.onended = () => finish();
          requestAnimationFrame(step);
        });

        try {
          if (typeof recorder.requestData === 'function' && recorder.state === 'recording') {
            recorder.requestData();
          }
        } catch (_) {}
        await new Promise((r) => setTimeout(r, 150));
        if (recorder.state !== 'inactive') recorder.stop();
        await stopped;

        const rawBlob = new Blob(chunks, { type: recorder.mimeType || mimeType });
        const fixed = await ensureSeekableVideoBlob(rawBlob, recorder.mimeType || mimeType);
        const seekableBlob = fixed.blob;
        notifyExtFallback(ext, fixed.ext);

        if (seg.url) URL.revokeObjectURL(seg.url);
        seg.blob = seekableBlob;
        seg.url = URL.createObjectURL(seekableBlob);
        seg.ext = fixed.ext;
        showBanner(`裁切片段（${seg.start.toFixed(1)}s ～ ${seg.end.toFixed(1)}s）已產生。`, 'success');
      } catch (err) {
        console.error(err);
        showBanner(`裁切失敗：${err && err.message ? err.message : '未知錯誤'}`, 'error');
      } finally {
        try {
          vid.pause();
          vid.removeAttribute('src');
          vid.load();
        } catch (_) {}
        stream.getTracks().forEach((t) => {
          try { t.stop(); } catch (_) {}
        });
        seg.processing = false;
        renderTrimSegments();
      }
    }

    function downloadTrimSegment(id) {
      const seg = appState.trimSegments.find((s) => s.id === id);
      if (!seg || !seg.url || !seg.blob) return;
      const baseName = (appState.trimFile?.name || 'clip').replace(/\.[^/.]+$/, '');
      const a = document.createElement('a');
      a.href = seg.url;
      a.download = `${baseName}_${seg.start.toFixed(1)}s_${seg.end.toFixed(1)}s.${seg.ext || 'mp4'}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
    }

    // 綁定事件與初始化
    window.addEventListener('DOMContentLoaded', () => {
      document.getElementById('speedFileInput')?.addEventListener('change', handleSpeedFileChange);
      document.getElementById('mergeFileInput')?.addEventListener('change', (e) => {
        handleMergeFilesAdded(e.target.files);
        e.target.value = '';
      });
      document.getElementById('trimFileInput')?.addEventListener('change', handleTrimFileChange);

      setSpeed(2.0);
      switchMode('speed');
      updateMergeSummary();
      renderTrimSegments();
    });
