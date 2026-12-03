# RustGIS 精簡 WebGIS 與回退

## 範圍

事件紀錄使用精簡圖層面板和 Leaflet 地圖；預設底圖是 NLSC EMAP 道路圖。RustGIS 0.9.0 的原生 CLI 負責向量匯入、格式轉換、原生專案儲存和匯出，不是把完整 RustGIS 網頁介面嵌入平台。點線面互動使用 Leaflet-Geoman。正射由原生 RustGIS 檢查、GDAL 驗證與製作 COG，再交給既有 TiTiler 分塊顯示，不把整張 TIFF 下載進瀏覽器。

- 匯入 KML、GeoJSON (`.geojson` / `.json`)、SHP ZIP 或同名配套檔、具地理定位的 TIFF。
- SHP 配套檔請提供 `.shp`、`.dbf`、`.shx`、`.prj`；可加 `.cpg`。
- 新增與編輯點、折線、多邊形、文字註記，復原／重做，附加照片。
- 圖層與圖徵編輯按儲存後寫回目前專案；照片另行上傳，必須先儲存圖徵。
- 「圖徵」區提供明確的儲存按鈕；選單一律以「編號 | 標籤」呈現，沒有標籤時顯示未命名。選單的顯示編號不取代底層穩定的 ProfileId。
- 照片上傳前可加敘述，之後可由側欄或大視窗的編輯入口修改／清空，最多 4000 字元；只更新資料庫文字，不替換原圖或圖徵綁定。
- 滑過圖徵時顯示依內容高度收合的照片預覽，點擊則直接開啟大視窗。大視窗提供多張照片切換、完整敘述及編輯入口；無照片時只選取圖徵。
- 匯出 GeoJSON、KML、SHP ZIP；混合點線面會拆成不同 SHP 放在同一 ZIP。SHP 欄位名稱受 10-byte 限制，會顯示提示；完整欄位請另存 GeoJSON。
- TIFF 匯出原始影像；不把向量匯出成 TIFF。向量匯出不包含照片檔，照片仍永久存於專案中。
- 初次開啟只取得圖層清單；點選圖層或勾選顯示才載入圖資。母專案仍使用原時間軸。

圖層區只提供一個「＋新增圖層」入口：選「空白圖層」開始繪圖，或「從檔案建立」匯入。匯出屬於已存在且有資料的圖層操作，收在「匯出圖層」選單，不在新增流程裡顯示下載按鈕。

Google 底圖未啟用，沒有新增 Google 金鑰、帳務或計費服務。

## 座標、量測與 CSV 圖表

工具列直接顯示名稱，不再重複顯示事件標題與版本。版本可在重新載入按鈕的提示查看。

「座標」可逐列或貼上 CSV／Tab 的 X、Y 建立點、線、多邊形，接受 EPSG:4326 或 EPSG:3826。座標由固定 RustGIS 引擎轉換；加入後仍是可復原的草稿，必須確認變更才寫回圖層。

距離、面積由 RustGIS `raster.measure` 計算 WGS84 橢球量測，以 m、m² 顯示，面積另顯示周長。量測圖形僅供當次查看，不會自動新增圖徵，也不代表沿地表高低起伏的三維距離。

整個圖層與單一圖徵都可附加照片或 CSV 圖表，沿用既有 DataFile 儲存，無新增資料表。CSV 是人工上傳的 UTF-8 資料（可含 BOM），不串接 GNSS 或其他外部監測 API。可選 X 軸欄位與日期／數值／類別、1 至 6 個數值欄、日期格式、單位、標題與敘述。設定可重開編輯，原始 CSV 不覆寫，缺值維持 null 而非補 0；日期無時區時以 Asia/Taipei 解讀。每個附件上限 10 MiB，CSV 最多 50,000 列、64 欄。

圖徵附件以穩定的編輯識別碼綁定，與選單編號無關；舊照片的 ProfileId 綁定方式保持相容。未保存的圖徵須先確認變更才能附加。附件編輯中切換選取或離開時會提示，照片與圖表設定保存後可重新登入查看。私人登入可下載原始 CSV，免登入分享僅提供選定欄位的圖表及照片，不提供原始 CSV。新增附件目前供 GIS 查看，照片與圖表均不自動插入 PDF／Word 報告；原有照片報告流程不變。

`scripts/test-gis-attachments-browser.mjs` 在獨立 PostgreSQL／RustGIS／Chrome 中驗證座標建立、量測、兩種附件範圍、5,000 列 CSV 的缺值與無效日期、重新登入、設定編輯、原檔下載、單筆移除，以及匿名查看、拒絕原始 CSV／寫入和撤銷連結。實際檢查桌面與 320／390px 手機圖表像素，完成後清除測試資料及程序。

## 安裝與啟動

```bash
npm run gis:setup-cli
```

安裝器目前支援 macOS arm64 / x64，驗證固定發行包 SHA256 後，放在不提交 Git 的 `.Codex/vendor/rustgis-cli/0.9.0/<platform>-<arch>/`。慢速網路可將已下載的官方壓縮包路徑傳入：`npm run gis:setup-cli -- /path/to/archive.tar.gz`。其他平台須另行安裝匹配版本並設定 `RUSTGIS_CLI_PATH`；目前未完成 Linux/Docker 上線驗收，不能直接視為可部署成品。

後端需要 `gdalinfo`、`gdal_translate`、`zip`；TiTiler 需要既有 Python/rasterio 環境。後端使用既有資料庫設定，不改帳密、不播種資料。

```bash
ALLOWED_ORIGINS=http://127.0.0.1:5176 FRONTEND_URL=http://127.0.0.1:5176 npm run dev:backend
```

```bash
TITILER_ASSET_ORIGIN=http://127.0.0.1:3001 npm run dev:titiler
```

```bash
VITE_API_URL=/api VITE_STATIC_URL= VITE_BACKEND_ORIGIN=http://127.0.0.1:3001 \
  VITE_RUSTGIS_ENABLED=true VITE_TITILER_URL=/titiler \
  VITE_TITILER_ORIGIN=http://127.0.0.1:8080 \
  VITE_TITILER_ASSET_ORIGIN=http://127.0.0.1:3001 \
  npm --prefix frontend run dev -- --host 127.0.0.1 --port 5176 --strictPort
```

開啟 <http://127.0.0.1:5176/>。新介面不需要 8790 埠或獨立 iframe 網域；已移除被取代的完整原生網頁原型。`gis:setup` 也會安裝同一個 CLI。

## 資料與權限

新 API 為 `/api/gis/:projectId`，寫入須登入且具 editor/admin 權限。專案、圖層使用 UUID 並綁定資料庫查詢；檔案名稱不當作任意路徑使用。資料庫操作經既有 Sequelize 模型與交易，不新增資料表。

照片敘述更新使用 `PATCH /api/data/feature/:uploadId`，沿用既有 `feature_uploads` 表及新最小 Sequelize 模型；檢查附件、來源檔案和專案尚未刪除，沿用相同角色權限。瀏覽者可看圖但不能編輯。

原始上傳檔、正規化顯示副本、RustGIS 原生 `.rgis` 分別保存於新 UUID 目錄。編輯維持同一個 DataFile ID 與穩定 `ProfileId`，既有照片繼續綁定；舊圖資有必要時只在暫存區轉換，讀取和匯出不修改原始紀錄。儲存採版本檢查與資料庫鎖；遇到他人更新會拒絕覆蓋，保留本機尚未儲存的編輯。

原始檔不覆寫，失敗交易清除本次產物；移除圖層為既有軟刪除。新舊版本檔案會占用空間，目前沒有自動清除歷史檔案，不可直接刪除 uploads 當作回退。

CLI 使用固定命令、無 shell、停用插件和已儲存秘密，有逾時與有限併發。向量與 ZIP 實際展開上限 64 MiB，ZIP 最多 500 成員且只能包含 SHP 與配套檔。TIFF 和整批上傳上限 512 MiB；最多 20 檔。TiTiler 只接受固定後端來源、五分鐘內的單檔資產授權，不接收帳號 JWT 簽章秘密。瀏覽器離開未儲存編輯時會詢問確認。

## 固定版本與授權檔

RustGIS 發行版本為 [0.9.0](https://github.com/opengeos/RustGIS/releases/tag/v0.9.0)。macOS arm64 CLI SHA256：`4aba8c0d6faaac8d2bb76c409548bcfd4e9b536a6afe791358cc9b6f2b159e6c`。

安裝器保留發行包中的 Apache-2.0 `LICENSE` 與 `THIRD-PARTY-LICENSES.txt`；交付執行檔時必須一併保留這些授權告知。校驗碼不代表完整上游安全稽核，個別相依元件仍以發行包的第三方授權清單為準。

## GIS 分享與事件調查報告

向量圖層可選顏色，沿用 `metadata.layer_color` 並與圖層版本一起儲存；復原、重新登入、原 Leaflet 地圖和分享頁均可使用保存的顏色。正射影像不套用向量顏色。

事件的分享連結開啟唯讀 Leaflet 圖面，不再開啟報告。持連結者可免登入查看專案及子專案範圍內的圖層、圖徵與照片敘述；連結七天到期，也可提前撤銷。沒有新增、編輯或上傳控制。分享碼只置於網址片段和專用請求標頭，不作為帳號登入憑證。

公開向量資料至多 10,000 圖徵／8 MiB，超限拒絕而不悄悄畫出部分資料。清單至多 50 個 GIS 圖層、照片至多 200 張；有節錄或載入失敗時會提示。正射經限定專案、檔案及座標的圖磚代理讀取，不公開來源路徑、內部資產授權或整張 TIFF。一般分享讀取與正射圖磚分別限制每 IP 每分鐘 120／600 次。

後端 `TITILER_ASSET_ORIGIN` 必須與 TiTiler 使用的同名設定一致；Compose 預設均為 `http://backend:3001`，原生預設 `http://localhost:3001`。`TITILER_INTERNAL_URL` 是後端可連到的 TiTiler 服務網址。

報告納入已儲存的圖徵、圖層清單、對應照片及敘述，標示標籤、照片或拍攝時間等資料缺漏，不自行推論現地安全或致災原因。主文和附錄設有節錄上限並明示限制。PDF／Word 靜態區位圖不含正射影像；互動預覽及分享圖面可另開啟正射圖層。

`scripts/test-gis-publication-browser.mjs` 使用前述暫存驗收環境，檢查免登入地圖、實際正射圖磚、照片大視窗、手機版、撤銷連結與報告下載。未以客戶實際大幅正射或正式 Docker 主機驗收。

## 回退

1. 事件預設使用精簡 WebGIS，原圖台返回鈕預設隱藏。原圖台與回退程式仍保留；如需重新開放畫面切換，可由程式明確啟用 `allowLegacyMap`，不提供一般使用者誤觸入口。母專案時間軸不變。
2. 設 `VITE_RUSTGIS_ENABLED=false` 後重啟前端或重新建置，可停用新入口。不需回滾資料庫結構，舊地圖仍可讀取已保存的正規化 GeoJSON/COG。
3. 停用時不要刪除任何圖資、原始檔或資料庫。停用入口不會還原已明確儲存的編輯；需要舊版本時應由保留原檔另行匯入。
4. 程式備份在本機 `.Codex/checkpoints/2026-12-02-before-rustgis/manifest.json`，有原始檔 SHA256。程式回退只還原此整合檔案，先比較後續修改；禁止整個工作目錄重設，以免移除其他安全修補。

## 驗證

```bash
npm --prefix backend test -- --runInBand tests/rustgis-engine.test.js tests/gis-workspace.test.js
npm --prefix frontend test
npm --prefix frontend run build
```

原生測試直接執行固定版本 RustGIS CLI，並非模擬格式解析。`scripts/test-rustgis-lite-server.mjs` 與 `scripts/test-rustgis-lite-browser.mjs` 用獨立暫存 PostgreSQL、合成圖資和新瀏覽器，驗證匯入、繪圖、儲存、照片、重新登入、再編輯和匯出；不使用真實帳號或專案。

本機完整流程已通過：真實原生引擎與獨立 PostgreSQL、四種格式、點線面／註記儲存、照片及敘述新增／編輯／清空、重新登入、hover 小預覽與點擊大視窗、多張照片切換、匯出及 320/390px 手機版。瀏覽器檢查實際正射圖磚及照片像素，而非只檢查元素存在。

復原最多保留 30 個步驟／8 MiB 差異內容；已驗證 3/19 MiB 圖層修改標籤不複製整層。單次大型幾何變更超過復原容量會明確提示，仍可正常儲存。

右側繪圖與幾何編輯只先產生目前圖層的未儲存草稿，圖上顯示不等於已保存。「待確認變更」列明目標圖層；確認後透過原有版本檢查儲存，取消則詢問後僅還原此圖層全部未儲存的圖形、名稱、顏色及標籤，不影響其他圖層草稿。讀取失敗時保留尚未完成的草圖，無效或共線的多邊形不會被誤當成已完成。

選中圖徵後，資料旁的垃圾桶可刪除單筆點、線、面或註記，確認變更後才保存；可用復原取回。此操作不刪除整個圖層，也不一併刪除已附照片。

未驗收任意 TIFF 壓縮、所有 EPSG、客戶實際大型正射或正式 Linux/Docker，不能把合成檔案驗收等同所有客戶原檔皆可匯入。正式交付前須以客戶檔案確認定位、色彩、遮罩、效能與備份還原；推送 GitHub 分支不代表已部署至正式環境。
