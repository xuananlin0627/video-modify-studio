// 打包成可上架 / 分享的 zip（只包含擴充功能需要的檔案）
const { execFileSync } = require('child_process');
const fs = require('fs');
fs.mkdirSync('dist', { recursive: true });
const out = 'dist/video-speed-studio.zip';
if (fs.existsSync(out)) fs.rmSync(out);
execFileSync('zip', ['-r', out, 'manifest.json', 'background.js', 'icons',
  'app/index.html', 'app/app.js', 'app/seekfix.js', 'app/styles.css'], { stdio: 'inherit' });
console.log('已輸出', out);
