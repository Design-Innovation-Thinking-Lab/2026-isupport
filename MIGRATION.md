# 移植說明：GAS v5.10 → Vercel + Supabase

審查用清單。來源：`失智小幫手LINEBot_GAS_v5.10.gs`（3,544 行、131 個函式）。
原則：只改平台逼不得已的地方；提示詞、門檻、訊息文字、postback 格式、Rich Menu 定義、函式名稱不變。
程式中每個行為改變處都有 `// MIGRATION:` 註解（`grep -rn "MIGRATION" api lib scripts`）。

## 1. 全面性的機械式轉換（不另逐條列出）

| GAS | 移植後 |
|---|---|
| 同步函式 | 碰到資料庫、網路、快取的函式全部改 `async`，所有呼叫處都 `await`（`scripts/check-awaits.js` 檢查 lib／api／scripts：94 個 async 函式、301 個呼叫處，全部有 await） |
| `SpreadsheetApp` 讀寫 | postgres.js 的 SQL，表名帶 schema（`DB_SCHEMA`，預設 `isupport_v5`）。讀取用 `values()` 回傳二維陣列並把 `null` 轉成 `""`，等同 `getValues()`，因此 `r[0]`、`r[PCOL.x]` 這類程式碼不變 |
| `getRange(row, col).setValue` | 以主鍵更新：`user_profiles.user_id`、`visit_logs.id`、`patients.patient_code`、`knowledge_base.chunk_id`、`conversations.id` |
| `CacheService` | `kv` 表（`value` 為 jsonb 字串，與 CacheService 一樣由呼叫端 JSON 編解碼），TTL 不變：`session_` 1800s、`profile_` 1800s、`onboard_` 1800s、`pending_scope_` 900s、`pending_report_` 1800s、`pending_amend_` 1800s、`dispname_` 21600s、`advice_count_` 30 天 |
| 執行時寫入的 `PropertiesService` | `kv` 表、不過期：`RICHMENU_DEFAULT_ID`、`RICHMENU_CW_ID`、`NOTIFIED_CAREWORKERS` |
| 靜態指令碼屬性 | `process.env`，同名、同預設值。`SHEET_ID` → `DATABASE_URL`／`POSTGRES_URL`；新增 `LINE_CHANNEL_SECRET`、`CRON_SECRET`、`DB_SCHEMA` |
| `UrlFetchApp.fetch(..., muteHttpExceptions)` | `fetch`（非 2xx 不丟例外，與 muteHttpExceptions 相同；回應一樣讀成文字再 `JSON.parse`） |
| `Utilities.formatDate(d, "Asia/Taipei", fmt)` | `formatDate()`（`Intl.DateTimeFormat`，固定台北時區） |
| `Utilities.sleep` | `await sleep()` |
| `Logger.log` | `console.log` |
| 寫入 boolean 欄位的 `"TRUE"`／`"FALSE"` | `true`／`false`（讀取仍沿用 `row[8] === "TRUE" \|\| row[8] === true`） |

## 2. 函式對照表

狀態：**原樣**＝邏輯相同，只有上表的機械式轉換；**改寫存取**＝試算表／快取存取改成 SQL／kv，語意相同；
**行為變更**＝見第 3 節；**移到腳本**＝改為本機 CLI；**移除**＝平台不需要。

| § | GAS 函式 | 新位置 | 狀態 |
|---|---|---|---|
| 2 | getConfig | lib/config.js | 改寫存取（環境變數；sheetId → databaseUrl） |
| 2 | checkConfig | lib/config.js | 改寫存取（必要項 sheetId → databaseUrl） |
| 3 | logError | lib/log.js | 行為變更（#2 不再刪舊列、#11 時區） |
| 3 | safeExecute | lib/log.js | 原樣（await 回呼） |
| 4 | getOrCreateSheet | — | 移除（db/schema.sql） |
| 4 | _ensureHeaders | — | 移除（db/schema.sql） |
| 4 | getOrCreateUserProfilesSheet … getOrCreateGroupCheckinsSheet（10 個） | — | 移除（db/schema.sql） |
| 4 | trimSheet | — | 移除（#2） |
| 4 | initializeAllSheets | — | 移除（db/schema.sql；healthCheck 改為回報缺表） |
| 4 | setupV510 | — | 移除（db/schema.sql 已含 v5.10 欄位） |
| 4 | onOpen | — | 移除（試算表選單；改用 scripts/） |
| 5 | saveUserProfile | lib/profiles.js | 改寫存取（update by user_id，沒有才 insert） |
| 5 | getUserProfile | lib/profiles.js | 改寫存取 |
| 5 | _cacheProfile | lib/profiles.js | 改寫存取（kv） |
| 5 | _updateSummaryInSheet | lib/profiles.js | 改寫存取 |
| 5 | updateConversationSummary | lib/profiles.js | 原樣 |
| 6 | handleNewUser | lib/profiles.js | 改寫存取（insert … on conflict do nothing） |
| 6 | handleOnboardingPostback | lib/profiles.js | 改寫存取（kv） |
| 6 | _sendOnboardingQ、_sendQ4B、_buildCompletionMsg | lib/profiles.js | 原樣 |
| 7 | getEmbedding | lib/ai.js | 原樣 |
| 7 | cosineSimilarity | lib/ai.js | 原樣 |
| 7 | importKnowledgeBase | scripts/tools.js | 移到腳本＋行為變更（#9） |
| 7 | fillMissingEmbeddings | scripts/tools.js | 移到腳本 |
| 7 | retrieveRelevantChunks | lib/ai.js | 行為變更（#6 排序、#7 embedding 分開讀） |
| 8 | saveUserSession、getUserSession | lib/profiles.js | 改寫存取（kv） |
| 9 | _getAllPatients | lib/careworker.js | 行為變更（#6 排序） |
| 9 | _rowToPatient | lib/careworker.js | 原樣（`row` 欄位保留但無人使用） |
| 9 | getPatientsForCareworker、_isAuthorizedCareworker | lib/careworker.js | 原樣 |
| 9 | _ageFromBirthYm | lib/careworker.js | 行為變更（#11 台北時區） |
| 9 | formatPatientProfile | lib/careworker.js | 原樣 |
| 9 | seedTestPatients | scripts/tools.js | 移到腳本 |
| 10 | _cellText | lib/orgsheet.js | 行為變更（#10 讀 UTC 欄位） |
| 10 | _pad2 | lib/careworker.js | 原樣 |
| 10 | _normHeader、_isExampleRow、parseDuoduoWorkbook | lib/orgsheet.js（`parseOrgWorkbook`，改依 `SHEET_FORMAT` 比對欄位標題） | 原樣 |
| 10 | _loadCheckinMap | lib/orgsheet.js（`loadCheckinMap`，可限定群組） | 改寫存取 |
| 10 | handleGroupCheckin | lib/careworker.js | 行為變更（#1 不再自動匯入，TODO） |
| 10 | importDuoduoData | lib/orgsheet.js（`importOrgData`，多機構） | 移到腳本＋行為變更（#10） |
| 11 | setupPatientsEditTrigger | — | 移除（無 onEdit 觸發器） |
| 11 | onPatientsEdited | api/cron/health-check.js、scripts/notify-authorized-careworkers.js、lib/orgsheet.js | 行為變更（#3） |
| 11 | notifyNewlyAuthorizedCareworkers | lib/careworker.js | 改寫存取（kv） |
| 12 | _isCwCommand | lib/careworker.js | 原樣 |
| 12 | handleCareworkerCommand | lib/careworker.js | 改寫存取（kv） |
| 12 | _replyPatientPicker、handleCareworkerMenu、_replyNotAuthorized | lib/careworker.js | 原樣 |
| 13 | askScope、resolveScope | lib/careworker.js | 改寫存取（kv） |
| 13 | _detectScope | lib/careworker.js | 原樣（同步） |
| 14 | startVisitReport | lib/careworker.js | 改寫存取（kv） |
| 14 | structureVisitReport、_confirmButtons | lib/careworker.js | 原樣 |
| 14 | createVisitReport | lib/careworker.js | 改寫存取 |
| 14 | _findVisitRow | lib/careworker.js | 改寫存取（回傳 id 取代列號；同 report_id 取最早一筆，與 GAS 相同） |
| 14 | handleReportConfirm、amendVisitReport | lib/careworker.js | 改寫存取（以 id 更新） |
| 14 | _getRecentVisitReports | lib/careworker.js | 改寫存取（個案／日期條件改在 SQL，依 id 排序後 `slice(-max)`） |
| 15 | handleBriefingRequest | lib/careworker.js | 原樣 |
| 15 | buildPatientBriefing | lib/careworker.js | 改寫存取（#8 最近 801 列） |
| 15 | _botTextFromLog | lib/careworker.js | 原樣 |
| 16 | getLineDisplayName | lib/line.js | 改寫存取（kv） |
| 16 | _writeDisplayName | lib/profiles.js | 改寫存取 |
| 16 | backfillDisplayNames | scripts/tools.js | 移到腳本（不再寫表頭） |
| 16 | saveUserRole | lib/profiles.js | 改寫存取 |
| 16 | handleRoleSwitch | lib/profiles.js | 原樣 |
| 16 | setupRoleColumn | scripts/tools.js | 移到腳本（`update … set role = 'family' where role 空白`） |
| 17 | _lineApi | lib/line.js | 原樣（fetch） |
| 17 | setupRichMenu、setupCareworkerRichMenu、_createRichMenuWithImage | scripts/setup-rich-menus.js | 移到腳本＋行為變更（#12 圖檔來源） |
| 17 | linkCareworkerRichMenu | lib/line.js | 改寫存取（RICHMENU_CW_ID 讀 kv） |
| 17 | unlinkUserRichMenu | lib/line.js | 原樣 |
| 17 | linkCareworkerMenuForExisting、deleteAllRichMenus | scripts/setup-rich-menus.js | 移到腳本 |
| 18 | buildSystemPrompt | lib/ai.js | 原樣（改 async，因 buildCareworkerPrompt 要讀服務回報） |
| 19 | buildCareworkerPrompt | lib/ai.js | 原樣 |
| 20 | callAI、callAISimple、callClaude、callGemini | lib/ai.js | 原樣（fetch） |
| 20 | parseStructuredResponse、_rescueTruncatedJson | lib/ai.js | 原樣（同步） |
| 21 | doPost | api/webhook.js（`POST`） | 行為變更（#4 簽章驗證） |
| 21 | processEvent | lib/bot.js | 原樣 |
| 21 | runQA | lib/bot.js | 原樣 |
| 22 | incrementAdviceCount | lib/bot.js | 改寫存取（#5 TTL） |
| 22 | sendQuickReplyRating、sendSurveyInvite、handleSurveyStep、replyWithImproveQuestion | lib/bot.js | 原樣 |
| 22 | logFeedback | lib/bot.js | 改寫存取（rating 以字串寫入 text 欄） |
| 23 | _qrPostback、replyMessages、replySimple、pushMessages、pushMessage | lib/line.js | 原樣 |
| 23 | notifyAdmin | lib/log.js | 原樣 |
| 23 | _structuredToPlain、replyToUser、cleanForLine、buildTextMessage | lib/line.js | 原樣（cleanForLine、buildTextMessage 在 GAS 中也沒有被呼叫） |
| 24 | logConversation | lib/bot.js | 改寫存取（`USD_TWD_RATE` 讀環境變數） |
| 24 | _scopeLabel | lib/bot.js | 原樣 |
| 24 | backfillConversationLabels | scripts/tools.js | 移到腳本（只更新有變動的列，結果相同） |
| 24 | logGeneralQuestion | lib/bot.js | 改寫存取 |
| 25 | writeDailyStats | lib/bot.js → api/cron/daily-stats.js | 行為變更（#13） |
| 26 | healthCheck | lib/bot.js → api/cron/health-check.js | 行為變更（#14） |
| 27 | setupAllTriggers、removeAllTriggers、listTriggers | — | 移除（vercel.json crons） |
| 28 | testConfig | scripts/tools.js | 移到腳本（SHEET_ID 那行改顯示 DATABASE_URL、LINE_CHANNEL_SECRET） |
| 28 | previewDuoduoImport | scripts/import-org.js（`--preview`）；後台「儲存並檢查」 | 移到腳本 |
| 28 | testStructureVisitReport、testEmbedding、testRAG、testFullResponse、runFullTest | scripts/tools.js | 移到腳本 |

## 3. 行為變更

1. **群組報到後不再自動匯入朵朵資料**（`handleGroupCheckin`，`// MIGRATION: TODO`）。見第 4 節。
   報到本身（記錄 UID、群組、暱稱，回覆「✅ 已報到…」）照舊；回覆文字不變，其中「稍後會收到開通通知」現在要等研究團隊執行匯入腳本。
2. **ErrorLog 不再只保留 500 列**：GAS 的 `logError` 每次呼叫 `trimSheet(sheet, 500)`；依移植規範不做刪除，`error_log` 會持續成長。需要時再手動清理。
3. **onEdit 觸發器（onPatientsEdited）消失**：在資料庫直接改 `patients.careworker_user_ids` 不會立即推播開通通知。
   改由：機構試算表匯入後（`lib/orgsheet.js`：群組報到、後台同步、`scripts/import-org.js`）、`scripts/notify-authorized-careworkers.js`（手動立即）、
   每日 health-check cron（最晚隔天）呼叫 `notifyNewlyAuthorizedCareworkers`。
4. **webhook 簽章驗證（新增）**：`x-line-signature` 不符或未設定 `LINE_CHANNEL_SECRET` → 401，不處理事件。GAS 版沒有驗證。
5. **`advice_count_` 的 TTL**：沿用原碼的 30 天。但 GAS CacheService 文件記載的上限是 6 小時，原系統實際上計數可能更早歸零（每 5 次建議邀請問卷的頻率因此可能比原系統高）。此外 CacheService 可能提早清除項目，kv 不會，所以 session 等狀態會確實保留到 TTL 為止。
6. **列順序**：試算表依列順序，資料表沒有固定順序，改用明確排序：
   - `patients`：`created_at, patient_code`（影響個案選單的排列與「只有一位個案」以外的 `find` 順序）。同批匯入的朵朵個案 `created_at` 相同，依代碼排序（DD01、DD02…；超過 DD99 時字串排序會錯位）。手動新增、沒有 `created_at` 的個案排最後。
   - `knowledge_base`：`module_number, lesson_number, chunk_id`（等於匯入順序；關鍵字同分時決定先後）。
   - `conversations`、`visit_logs`、`group_checkins`：`id`（寫入順序）。
7. **RAG 分兩次讀取**：第一層（關鍵字）不讀 3072 維 embedding；沒命中時才再讀一次含 embedding 的資料。結果相同，少傳約 1.5MB／次。
8. **出發前摘要的對話範圍**：「最近 800 列」→ 依 `id` 取最後 801 筆（GAS 的 `startRow = lastRow - 800` 實際含 801 列），其餘篩選不變。
9. **importKnowledgeBase**：讀本機 JSON（取代 Drive `CHUNKS_FILE_ID`）；先算完所有 embedding，再在同一交易中清空＋寫入（GAS 是先清空再逐筆算，失敗時會留下空的知識庫）。
10. **朵朵匯入**：讀匯出的 `.xlsx`（取代 `openById(DUODUO_SHEET_ID)`）；`LockService` → 交易內的 `pg_advisory_xact_lock`，整批在一個交易中（GAS 不是原子的）；以 `patient_code` 更新整列；`getUi().alert` → 終端機輸出。xlsx 讀取器把日期儲存格的牆上時間放在 UTC 欄位，`_cellText` 改讀 `getUTC*`（結果與 GAS 讀試算表時區相同）。讀取器已與 `db/import_sheets.py` 在去識別化試算表上比對，23,687 個儲存格全部一致。
11. **時區**：Vercel 為 UTC。`_ageFromBirthYm` 的「今年／本月」、`logError`（CRITICAL）與 `healthCheck` 通知中的 `toLocaleString("zh-TW")` 都改為指定 `Asia/Taipei`；其餘日期一律經 `formatDate(…, "Asia/Taipei", …)`。`writeDailyStats` 的「昨天」：台北沒有日光節約時間，`setDate(-1)` 在 UTC 下等於減 24 小時，再以台北時區格式化，結果相同。
12. **Rich Menu 圖檔**：Drive 檔案 ID → 本機 `assets/*.png`；選單 ID 存 `kv`。
13. **writeDailyStats**：時間篩選改在 SQL（同樣是 `dayStart ≤ ts ≤ dayEnd`）；「已存在」檢查改查 `stats.date` 主鍵（GAS 是比對第一欄字串，若試算表把日期字串自動轉成日期，檢查可能永遠不成立）。Vercel Hobby 的 cron 只保證在 01:00–01:59（台北）之間執行。
14. **healthCheck**：每天一次（GAS 每 6 小時；Hobby 限制）。`SHEET_ID` 檢查 → `DATABASE_URL`；缺表時不再自動建立，改回報「缺少資料表：…（請執行 db/schema.sql）」並檢查 `kv` 表；`RICHMENU_CW_ID` 讀 kv。`DUODUO_SHEET_ID` 檢查保留（現在只用於印出 xlsx 下載網址）。
15. **資料庫連線字串**：移除 `supa=`、`pgbouncer=` 查詢參數（Vercel 的 Supabase 整合會帶，postgres.js 會把它當成連線參數送出而被拒）。非本機連線預設 `ssl: 'require'`（URL 已有 `sslmode` 時以 URL 為準）。
16. **錯誤路徑**：CacheService 幾乎不會丟例外，kv 讀寫遇到資料庫錯誤會丟例外；這些例外會被 `processEvent` 外層的 `safeExecute` 接住並寫入 error_log（與 GAS 中其他例外的處理方式相同）。
17. **kv 不主動刪除過期列**：讀取時忽略過期列，寫入時覆蓋；資料量上限約為「使用者數 × 鍵種類」。

不變但值得注意：`BOT_NAME`、`ENABLE_ERROR_NOTIFY` 在 GAS 中也沒有被使用；`RICHMENU_DEFAULT_ID` 只寫不讀；
`checkConfig` 的錯誤訊息仍寫「指令碼屬性」；`saveUserProfile` 快取的是不含 `role`／`display_name` 的部分資料（GAS 的既有行為，保留）。

## 4. TODO

### 朵朵自動匯入（v5.10d，群組報到後）
> **已實作（2026-12-09，多機構版）**：採「公開連結下載 xlsx」（原本的選項 D 的變形：下載整份 xlsx，不另發佈 CSV）。
> 每個 LINE 群組在管理後台 `/admin` 設定自己的機構試算表；報到時下載該群組的試算表，只用該群組的報到暱稱補 UID。
> 程式在 `lib/orgsheet.js`；`scripts/import-duoduo.js` 改為 `scripts/import-org.js`（手動匯入本機檔案用）。
> 注意：試算表需設為「知道連結的任何人可以檢視」，含個資時請先確認合作單位同意。以下為原本的分析，保留參考。

**需要什麼**：`importDuoduoData` 重新讀取朵朵試算表的三個分頁，並用「服務員」分頁的 **Line 名稱**（找不到才用姓名）比對剛報到的群組暱稱來補 UID，再更新 Patients 並推播。
**為什麼不能只靠 patients 表**：`patients` 只存服務員**姓名**（`careworker_names`，未開通者加「（未開通）」），沒有 Line 名稱，也沒有朵朵其他欄位；而 Line 暱稱通常不等於本名，只比姓名會漏掉大多數人。照規範不加 Google 憑證，因此停用自動匯入，報到照常記錄。

可選方案：
- **A（目前）手動**：研究團隊看到報到後執行 `node scripts/import-duoduo.js 朵朵.xlsx`。最簡單，有人工延遲。
- **B 匯入時存快照**：`import-duoduo.js` 把三個分頁的值存進 `kv`（例如 `DUODUO_SNAPSHOT`），報到時用快照重跑 `parseDuoduoWorkbook`＋更新 Patients。不需憑證、即時開通；但用的是上次匯入時的朵朵資料（之後在試算表新增的服務員要再匯入一次）。約 30 行。
- **C Google Sheets API（service account）**：唯讀、把試算表分享給 service account。最接近原行為；需要管理憑證。
- **D 發佈為 CSV**：不需憑證，但個資會變成可公開存取的網址，不建議。
- **E 保留一小段 GAS**：綁在朵朵試算表上，報到時由 webhook 呼叫或定時把資料推到 Vercel。多一個要維護的系統。

### 其他
- Rich Menu 圖片尚未放入 `assets/`（GAS 版圖檔在 Drive）。
- 知識庫 chunks JSON 不在此 repo；目前知識庫（含 embedding）已由 `db/import_sheets.py` 從試算表匯入，只有重建知識庫時才需要 `importKnowledgeBase`。
- Vercel Function Region 需在專案設定中選與 Supabase 相同的區域（`vercel.json` 未寫死）。

## 5. 驗證

- `node --check`：所有 `.js` 通過。
- 動態 import 全部 `lib/`、`api/`、`scripts/import-duoduo.js` 成功；其餘 CLI 腳本以無參數執行顯示用法。
- `node scripts/check-awaits.js`：PASS（94 個 async 函式、301 個呼叫處；規則見腳本開頭）。
- `node scripts/smoke-test.js`（有／無 `SMOKE_XLSX` 範例資料各跑一次）：128/128 通過。涵蓋簽章錯誤 401、Verify、follow＋onboarding 全流程、家屬問答（關鍵字與語意兩層 RAG）、回饋與問卷、未開通／開通的角色切換、服務回報（回報 → 補充修改 → 確認）、出發前摘要、一般問題、`/重新開始`＋沒指定對象的提問（pending_scope → 選個案 → 回答原問題）、群組 join、群組一般訊息不回應、群組報到、朵朵匯入（用報到暱稱補 UID＋推播）、兩個 cron 端點（含台北日期的統計）、執行期間 error_log 無 ERROR。
- `db/import_sheets.py` 在加入 `kv` 表後的 schema 上匯入去識別化試算表成功（11 張表筆數與 db/README 一致）。
- 冒煙測試沒有涵蓋：Rich Menu 選單按鈕 `cw=*`（文字指令走同一個 `handleCareworkerMenu`）、`/更新資料`、`/清除記憶`、`/我的ID`、Gemini 作為主要模型、`scripts/tools.js`／`setup-rich-menus.js`／`notify-authorized-careworkers.js` 的實際執行（只確認可載入）、真實的 LINE／Claude／Gemini API。
