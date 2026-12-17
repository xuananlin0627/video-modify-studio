// 驗證 app/seekfix.js 的重新封裝結果（需要本機安裝 ffmpeg / ffprobe）
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

eval(fs.readFileSync(path.join(__dirname, '../app/seekfix.js'), 'utf8') +
  ';globalThis.ensureSeekableVideoBlob = ensureSeekableVideoBlob;');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seekfix-'));
const sh = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const probeDuration = (f) =>
  sh('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', f]).trim();
const frames = (f) =>
  Number(sh('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0',
    '-show_entries', 'stream=nb_read_frames', '-of', 'default=nw=1:nk=1', f]).trim());

const src = ['-f', 'lavfi', '-i', 'testsrc=duration=10:size=320x240:rate=24',
             '-f', 'lavfi', '-i', 'sine=duration=10'];
const cases = [
  {
    name: 'live WebM (無 Duration / Cues)',
    file: 'live.webm', mime: 'video/webm;codecs=vp8,opus', ext: 'webm',
    gen: ['-c:v', 'libvpx', '-g', '48', '-c:a', 'libopus', '-f', 'webm', '-live', '1']
  },
  {
    name: 'fragmented MP4',
    file: 'frag.mp4', mime: 'video/mp4;codecs=avc1,mp4a.40.2', ext: 'mp4',
    gen: ['-c:v', 'libx264', '-g', '48', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
          '-movflags', 'frag_keyframe+empty_moov+default_base_moof']
  }
];

(async () => {
  let failed = 0;
  for (const c of cases) {
    const input = path.join(tmp, c.file);
    const output = path.join(tmp, 'fixed_' + c.file);
    sh('ffmpeg', ['-v', 'error', '-y', ...src, ...c.gen, input]);
    const r = await ensureSeekableVideoBlob(new Blob([fs.readFileSync(input)]), c.mime);
    fs.writeFileSync(output, Buffer.from(await r.blob.arrayBuffer()));

    const dur = parseFloat(probeDuration(output));
    const before = frames(input), after = frames(output);
    let seekOk = true;
    try { sh('ffmpeg', ['-v', 'error', '-y', '-ss', '7', '-i', output, '-frames:v', '1', path.join(tmp, 'seek.png')]); }
    catch (_) { seekOk = false; }
    const decodeErr = sh('ffmpeg', ['-v', 'error', '-i', output, '-f', 'null', '-']).length === 0;

    const ok = r.ext === c.ext && Math.abs(dur - 10) < 0.2 && before === after && seekOk && decodeErr;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${c.name}  duration=${dur}s frames ${before}->${after} seek=${seekOk}`);
    if (!ok) failed++;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})();
