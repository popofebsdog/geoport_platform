# 專案唯讀 AI 助理

目前依使用者要求預設停用，前端頁籤隱藏、後端端點回 404；不會連接或啟動 Ollama。程式保留，但須前後端都明確設為 `true` 才開放。以下使用說明適用於日後自行啟用時。

## 使用範圍

啟用並登入後，精簡 WebGIS 工具列的「AI 助理」頁籤會開啟非模態懸浮視窗，不調整側欄或地圖尺寸。視窗可收起、停止查詢與清除對話，亮暗模式跟隨原頁面。

- 本機 Ollama 回答目前專案的已儲存資料；尚未確認的繪圖不會送進查詢。
- 沿用 RustGIS 0.9.0 原生 MCP 的 `list_layers`、`read_features`、固定 `table.statistics`。另外提供專案圖層清單與照片名稱／敘述，不傳照片像素或原始附件。
- 不開放 RustGIS 的通用 `ask`、任意命令或修改工具。模型不能新增、刪除、編輯、匯出資料，不能操作地圖。
- 分享頁不掛載助理；分享 token 不授權 AI。登入瀏覽者僅能呼叫特定的唯讀查詢端點，不因此取得其他 POST／編輯權限。
- 對話只保留在目前網頁記憶體；收起再開仍保留，清除、切換專案或重新整理即移除。不新增聊天資料表，不寫入專案。
- 回答帶有查詢來源；仍可能有模型判讀錯誤，不能據此做災害安全判定。大範圍查詢可能需要拆小；圖徵每次最多 20 筆，照片敘述最多 20 筆且文字截短。

## 本機設定

後端只連 `127.0.0.1`，瀏覽器不直接連 Ollama。不會自動安裝模型、不會回退雲端。

```dotenv
# backend/.env，不得提交
GIS_AI_ENABLED=true
GIS_AI_OLLAMA_PORT=11434
# 可留白，自動選已安裝、非遠端且支援工具呼叫的模型
GIS_AI_MODEL=gemma4:12b-it-q4_K_M
```

前端還需設定 `VITE_GIS_AI_ENABLED=true` 並重新啟動／建置。專案預設值與本次交付皆保持關閉。

Ollama 必須實際支援該模型架構；「已安裝」或 `/api/show` 列出能力不表示舊執行版本一定載得動。

本次這台 Mac 實測：Homebrew Ollama 0.22.0 不能讀取既有 Gemma 4；已安裝的 Ollama.app 0.40.18 曾完成原生工具查詢，但效能不符使用者期待，依要求停止本次啟動的服務／模型並隱藏功能。未更動兩者的安裝，也未下載模型。以下只是日後選擇重新啟用時的啟動方式：

```bash
OLLAMA_HOST=127.0.0.1:11434 OLLAMA_NO_CLOUD=1 /Applications/Ollama.app/Contents/Resources/ollama serve
```

先停止佔用同埠的舊版本。部署時 Ollama 與後端必須在同一主機／網路命名空間；本版刻意不接受遠端模型服務網址。

## 邊界與驗證

- 私有 GET `/api/gis-assistant/:projectId`：模型設定狀態。
- 私有 POST `/api/gis-assistant/:projectId/chat`：只接受使用者／助理純文字歷史及選定圖層 ID。
- 每次工具查詢、回覆前重新確認帳號啟用、憑證版本與有效期；專案權限沿用現有登入資料帳號政策。
- 所有圖層 ID 需屬於目前 URL 的專案；不接受模型指定路徑、URL、SQL、命令或其他專案 ID。
- 上下文先移除機密／路徑欄位；原生讀取使用獨立暫存 GeoJSON、停用外掛，不儲存結果回專案，完成刪除暫存。
- 整次 120 秒、單次模型 90 秒、最多 4 輪／6 次工具；同帳號 1 個、全服務 2 個查詢；每分鐘帳號 10 次提問／30 次狀態讀取。視窗關閉或離開會取消請求。
- 輸入 64 KiB、歷史 24 KiB、每次工具輸出 16 KiB、累計模型上下文 64 KiB，Ollama 回應上限 1 MiB。查詢中圖層版本變動就要求重新提問。

測試涵蓋實際原生 MCP、模擬本機 Ollama HTTP、權限／寫入拒絕、過期回覆、分享頁封鎖及獨立資料庫瀏覽器驗證。瀏覽器測試只使用可自動清除的測試專案：

```bash
GEOPORT_PLAYWRIGHT_PATH=/path/to/playwright \
GEOPORT_BROWSER_EXECUTABLE='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' \
node scripts/test-gis-assistant-browser.mjs
```

## 停用與退回

1. 後端設 `GIS_AI_ENABLED=false` 並重啟，AI 路由全部回 404。
2. 前端設 `VITE_GIS_AI_ENABLED=false`，重新啟動開發服務或重新建置，移除頁籤且不發送 AI 請求。
3. 原本匯入、繪圖、照片、圖表、分享與報告不依賴 AI，停用後照常運作；沒有需要還原的資料庫異動。

修改前含未提交工作內容的原始碼備份保留於本機 `.Codex/checkpoints/2026-12-03-before-gis-assistant/working-source.zip`，排除環境密鑰、上傳檔案及相依套件。不可用較舊的 Git 提交硬覆蓋其他尚未提交的預警與分享頁修改。
