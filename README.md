# 影片速度與剪輯工作室（Video Speed Studio）

一個 Chrome 擴充功能：在瀏覽器內完成**影片倍速、多段合併、單檔多段裁切**，
輸出**可拖曳跳轉**的 MP4 / WebM。所有處理都在本機完成，不上傳任何檔案，也不需要網路。

## 功能

- **單段加速**：0.5x ～ 4x，可選是否保留音訊
- **多段合併**：多支影片排序後合併，每段可個別設定速度
- **多段裁切**：同一支影片切出多個片段分別匯出
- **輸出可拖曳**：錄製完成後重新封裝，補上時長與跳轉索引

## 安裝（開發者模式）

1. 下載或 clone 此專案
2. 開啟 `chrome://extensions`，打開右上角「開發人員模式」
3. 點「載入未封裝項目」，選擇本專案資料夾
4. 點工具列的圖示即可開啟工作室（再次點擊會切換到已開啟的分頁）

`app/styles.css` 已預先編譯並一併提交，因此載入擴充功能**不需要** `npm install`。

## 開發

```bash
npm install        # 只有 Tailwind CSS 這個開發相依
npm run build:css  # 修改 index.html / app.js 的 class 後重新編譯樣式
npm run watch:css  # 邊改邊編譯
npm test           # 驗證重新封裝邏輯（需要安裝 ffmpeg）
npm run zip        # 輸出 dist/video-speed-studio.zip
```

### 專案結構

```
manifest.json        Manifest V3 設定
background.js        點擊圖示時開啟 / 切換到工作室分頁
app/index.html       介面
app/app.js           應用邏輯（單段加速、合併、裁切）
app/seekfix.js       重新封裝：WebM 補 Duration + Cues；fMP4 轉一般 MP4
app/styles.css       Tailwind 編譯結果（由 src/input.css 產生）
tests/               seekfix 的自動化測試
```

## 為什麼輸出檔原本無法拖曳？

`MediaRecorder` 輸出的是串流格式：WebM 沒有總時長與 Cues 索引，MP4 則是分段式（fMP4），
很多播放器因此無法跳轉。此專案在錄製結束後：

- **WebM**：解析 EBML 結構，重建 Info（Duration）、SeekHead 與 Cues，並把 Cluster 改為明確大小
- **MP4**：解析 moof/trun，重建 stts / stsc / stsz / stco / stss / ctts，輸出一般（非分段）MP4
- 副檔名依**實際容器格式**決定；瀏覽器不支援 MP4 錄製時會存成 `.webm`，不再把 WebM 偽裝成 `.mp4`

## 已知限制

- 以即時播放方式錄製：處理時間約等於「影片長度 ÷ 倍速」，處理中請勿關閉分頁
- 輸出為重新編碼，畫質取決於自動計算的位元率
- 真正的 MP4 輸出需要 Chrome 126+（或 Edge / Safari）支援 `MediaRecorder` 的 MP4

## 授權

MIT
