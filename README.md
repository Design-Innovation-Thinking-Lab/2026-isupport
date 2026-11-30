# 失智照顧小幫手 LINE Bot v5.10（Vercel + Supabase 版）

把 GAS 版 `失智小幫手LINEBot_GAS_v5.10.gs` 移植到 Node.js，部署在 Vercel，資料存在 Supabase（Postgres）。
功能、提示詞、訊息文字、postback 格式、Rich Menu 與 GAS v5.10 相同；所有因平台不同而改變的地方
在程式中以 `// MIGRATION:` 標註，並整理在 [MIGRATION.md](MIGRATION.md)。

- 家屬模式：onboarding 5 題、依 iSupport ABC 框架追問或給建議、跨對話記憶摘要、回饋與問卷
- 照服員模式：出發前摘要、服務回報（AI 整理＋確認）、個案提問／一般問題、群組報到
- RAG：關鍵字優先，沒命中再用 Gemini embedding 語意搜尋（在程式內計算 cosine，不需 pgvector）

## 檔案結構

| 路徑 | 內容 |
|---|---|
| `api/webhook.js` | LINE webhook（取代 `doPost`），驗證 `x-line-signature` |
| `api/cron/daily-stats.js` | 每日統計 `writeDailyStats` |
| `api/cron/health-check.js` | 健康檢查 `healthCheck`＋開通通知 `notifyNewlyAuthorizedCareworkers` |
| `lib/config.js` | 常數、`getConfig`、台北時區日期格式 |
| `lib/db.js` | Postgres 連線、`kv` 快取（取代 CacheService／PropertiesService） |
| `lib/log.js` | `logError`、`safeExecute`、`notifyAdmin` |
| `lib/line.js` | LINE API、回覆格式化 |
| `lib/ai.js` | RAG、System Prompt、Claude／Gemini 呼叫 |
| `lib/profiles.js` | 使用者資料、onboarding、session、角色切換 |
| `lib/careworker.js` | 個案、照服員指令、服務回報、出發前摘要、群組報到 |
| `lib/bot.js` | `processEvent`、`runQA`、回饋、對話紀錄、統計、健康檢查 |
| `scripts/` | 本機執行的管理工具（見下方） |
| `db/` | `schema.sql`、試算表匯入 `import_sheets.py`（見 [db/README.md](db/README.md)） |

## 環境變數

完整清單與說明見 [`.env.example`](.env.example)。

| 變數 | 必要 | 說明 |
|---|---|---|
| `LINE_TOKEN` | ✅ | Channel access token |
| `LINE_CHANNEL_SECRET` | ✅ | 驗證 webhook 簽章；未設定時所有 webhook 都會回 401 |
| `CLAUDE_API_KEY` / `GEMINI_API_KEY` | 至少一個 | 語意搜尋需要 `GEMINI_API_KEY` |
| `DATABASE_URL`（或 `POSTGRES_URL`） | ✅ | Supabase **Transaction pooler**（port 6543） |
| `CRON_SECRET` | ✅ | cron 端點驗證 |
| `ADMIN_USER_ID` |  | 錯誤與健康檢查通知 |
| `DB_SCHEMA`、`MAX_HISTORY`、`USD_TWD_RATE`、`DUODUO_SHEET_ID`、`BOT_NAME`、`ENABLE_ERROR_NOTIFY` |  | 預設值同 GAS |

`SHEET_ID`、`CHUNKS_FILE_ID`、`RICHMENU_*_IMAGE_FILE_ID` 不再使用。

## 部署步驟

1. **建立資料庫**（用非 pooled 連線，例如 Session pooler）
   ```bash
   export DATABASE_URL="postgresql://...:5432/postgres"
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/schema.sql
   python3 db/import_sheets.py 正式試算表.xlsx
   ```
   `schema.sql` 可重複執行；已建過表的資料庫再跑一次即可補上新的 `kv` 表。
2. **推到 GitHub → Vercel 匯入專案**（Framework Preset 選 Other，不需 build 指令）。
3. **設定環境變數**：Vercel → Settings → Environment Variables，填入上表。
   用 Vercel Marketplace 的 Supabase 整合時，`POSTGRES_URL` 會自動設定（程式會移除其中 postgres.js 不支援的 `supa=`、`pgbouncer=` 參數）。
4. **Function Region**：Settings → Functions → Region，選與 Supabase 相同的區域（例如 Supabase 在東京 → `hnd1`）。`vercel.json` 刻意不寫死 `regions`。
5. **部署**後，LINE Developers → Messaging API → Webhook URL 填
   `https://<project>.vercel.app/api/webhook`，按 Verify，並開啟 Use webhook。
6. **Rich Menu**（本機執行一次；ID 會存進資料庫 `kv`）：
   ```bash
   node --env-file=.env.local scripts/setup-rich-menus.js default    assets/richmenu-default.png
   node --env-file=.env.local scripts/setup-rich-menus.js careworker assets/richmenu-careworker.png
   ```
   圖片請放在 `assets/`（2500×843 與 2500×1686，PNG/JPEG，1MB 以內）。
7. **朵朵資料**：見下方 `import-duoduo.js`。

> `node --env-file` 需要 Node 20.6 以上；Node 18 請先 `export` 環境變數再執行。

## 排程（Vercel Cron，見 `vercel.json`）

| 端點 | 時間 | 內容 |
|---|---|---|
| `/api/cron/daily-stats` | 每天 17:00 UTC（台北 01:00） | 前一天（台北日期）的統計寫入 `stats` |
| `/api/cron/health-check` | 每天 00:00 UTC（台北 08:00） | 健康檢查（有問題時通知管理者）＋推播新開通照服員 |

- GAS 版健康檢查是每 6 小時；Vercel Hobby 方案只能每天一次，且實際執行時間可能落在該小時內任何時刻。Pro 方案可改回 `0 */6 * * *`。
- 端點需要 `Authorization: Bearer $CRON_SECRET`（Vercel 會自動帶）。手動測試：
  `curl -H "Authorization: Bearer $CRON_SECRET" https://<project>.vercel.app/api/cron/health-check`

## 管理腳本（本機執行）

| 指令 | 用途 |
|---|---|
| `node scripts/import-duoduo.js 朵朵.xlsx [--preview]` | 朵朵試算表（下載為 .xlsx）匯入 Patients，用群組報到暱稱補 UID，並推播開通通知；`--preview` 只看不寫 |
| `node scripts/notify-authorized-careworkers.js` | 直接在資料庫填照服員 UID 後，立即推播開通通知（取代試算表的 onEdit 觸發器） |
| `node scripts/setup-rich-menus.js default\|careworker [圖片]\|delete-all` | 建立／刪除 Rich Menu |
| `node scripts/tools.js <函式>` | `importKnowledgeBase <chunks.json>`、`fillMissingEmbeddings`、`seedTestPatients`、`backfillDisplayNames`、`backfillConversationLabels`、`setupRoleColumn`、`healthCheck`、`writeDailyStats`、`testConfig`、`testEmbedding`、`testRAG`、`testFullResponse`、`testStructureVisitReport`、`runFullTest` |
| `node scripts/smoke-test.js` | 本機端對端測試（見下方） |
| `node scripts/check-awaits.js` | 檢查所有 async 函式的呼叫處都有 `await` |

所有腳本都讀環境變數（`DATABASE_URL`、`LINE_TOKEN`…），與正式環境共用同一個資料庫。

### 群組報到之後

GAS v5.10d 在群組有人「報到」後會自動讀取朵朵試算表並開通。移植版沒有 Google 憑證，**自動匯入已停用**：
報到照常記錄在 `group_checkins`；研究團隊看到新的報到後，下載朵朵試算表並執行
`node scripts/import-duoduo.js 朵朵.xlsx`，名單上的人就會被開通並收到通知。詳見 MIGRATION.md。

## 本機測試

```bash
npm install
node scripts/smoke-test.js
# 加上去識別化範例資料：
SMOKE_XLSX=/path/2026.08.10_iSupport_V5.1_去識別化.xlsx node scripts/smoke-test.js
```

用 Homebrew 的 Postgres 16 起暫時資料庫（`PG_BIN` 可改路徑），假造 LINE／Claude／Gemini 回應，
不會連線到任何外部服務。結束時自動刪除暫時資料庫。

## 需求

- Node.js 18.18 以上（Vercel 使用 Node 20／22）
- 相依套件只有 [`postgres`](https://github.com/porsager/postgres)（postgres.js）
