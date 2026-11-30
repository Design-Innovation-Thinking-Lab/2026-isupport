# db：失智症小幫手（v5 chatbot）資料庫

把 GAS 版使用的 Google 試算表，搬到 Supabase（Postgres）的獨立 schema。

| 檔案 | 用途 |
|---|---|
| `schema.sql` | 建立 schema `isupport_v5` 與 11 張資料表，另加 bot 執行用的 `kv` 表 |
| `import_sheets.py` | 讀取試算表匯出的 `.xlsx`，複製到對應的資料表 |

## 需要的工具

- `psql`（Postgres 用戶端，macOS：`brew install postgresql@16`）
- Python 3（只用標準函式庫，不需要 `pip install`）
- **不需要 pgvector**（原因見下方〈知識庫與向量檢索〉）

## 使用步驟

### 1. 取得連線字串
建立資料表與匯入請用**非 pooled** 的連線字串（Session pooler 或直接連線）。Transaction pooler 不支援建表時需要的部分功能。

- Vercel Marketplace 建立的 Supabase：環境變數 `POSTGRES_URL_NON_POOLING`
- 獨立的 Supabase：專案頁面 **Connect** → Session pooler

```bash
export DATABASE_URL="postgresql://..."
```

### 2. 建立 schema 與資料表
```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/schema.sql
```
可重複執行（`create ... if not exists`），不會影響已有的資料。

### 3. 匯出試算表
Google 試算表 → 檔案 → 下載 → Microsoft Excel（.xlsx）。

> 正式環境請使用**正式試算表**的匯出檔。去識別化版本的使用者 ID 已被替換，只適合測試。

### 4. 匯入
```bash
python3 db/import_sheets.py 試算表.xlsx
```

| 選項 | 說明 |
|---|---|
| `--schema 名稱` | 匯入到其他 schema（預設 `isupport_v5`） |
| `--replace` | 先清空資料表再匯入。**未加此選項時，只要任一資料表已有資料就會拒絕匯入** |

匯入在同一個交易中進行，任何一筆失敗就整批還原。完成後會列出每張資料表的筆數。

## 資料表

10 張 GAS 工作表一對一對應，欄位名稱與順序沿用試算表；另加 `doctor_reviews`。

| 試算表工作表 | 資料表 | 主鍵 | 內容 |
|---|---|---|---|
| UserProfiles | `user_profiles` | `user_id` | 使用者資料、onboarding、角色、跨對話記憶摘要 |
| KnowledgeBase | `knowledge_base` | `chunk_id` | iSupport 教材 chunk 與 embedding |
| Conversations | `conversations` | `id` | 每一輪對話、token 與成本 |
| ErrorLog | `error_log` | `id` | 系統日誌 |
| Stats | `stats` | `date` | 每日統計 |
| Feedback | `feedback` | `id` | 使用者回饋 |
| Patients | `patients` | `patient_code` | 個案名單、照服員授權 |
| VisitLogs | `visit_logs` | `id` | 照服員服務回報 |
| GeneralQuestions | `general_questions` | `id` | 照服員一般問題 |
| GroupCheckins | `group_checkins` | `id` | 群組報到 |
| DoctorReviews | `doctor_reviews` | `review_id` | 醫師評審（非 GAS 建立，但在同一份試算表） |
| （無，取代 CacheService／指令碼屬性） | `kv` | `key` | 快取（session、待處理狀態…，有到期時間）與 Rich Menu ID 等設定；匯入腳本不處理 |

沒有主鍵欄位的工作表，加上自動編號的 `id`。資料表之間不設外鍵，以便原樣保留試算表中的資料。

### 型別轉換

| 試算表內容 | 資料庫型別 | 說明 |
|---|---|---|
| 日期時間（Excel 序號） | `timestamptz` | 試算表為台灣時間（GAS 專案時區），以 +08:00 轉換 |
| 數字（token、回應時間、成本） | `integer`／`numeric` | |
| onboarding_done（1／0） | `boolean` | |
| embedding（JSON 陣列字串） | `double precision[]` | 數值與原始資料完全相同 |
| 逗號分隔清單（chunks_used、careworker_user_ids…） | `text` | 沿用原格式，由程式解析 |
| JSON 字串（ErrorLog.details、VisitLogs.structured_json） | `text` | 沿用原格式 |
| Feedback.rating | `text` | 混有數字（1／0／-1、1–5）與文字（理解力、流暢度…），保留原值 |

### 欄位對應方式
欄位依 GAS v5.10 程式的定義**順序**對應，不依賴 `.xlsx` 的標題列，因為匯出檔有時缺少欄名（例如 `embedding`、`conversation_summary`）。但標題列如果有文字且與定義不同，或有未定義的欄位，匯入會中止，避免欄位錯位。新增欄位時，`schema.sql` 與 `import_sheets.py` 的 `SPEC` 要一起更新。

## 知識庫與向量檢索

**不需要 pgvector。** GAS 版的檢索流程（`retrieveRelevantChunks`）是：

1. 讀出知識庫全部 23 筆
2. 第一層：關鍵字與標籤計分，有命中就直接使用
3. 第二層（沒命中時）：呼叫 Gemini 取得問題的 embedding（`gemini-embedding-001`，3072 維），在程式內用 `cosineSimilarity` 逐筆計算相似度

pgvector 的用途是讓資料庫本身計算向量距離，並在大量資料時用索引加速。目前只有 23 筆，在程式內計算不到 1 毫秒，因此 embedding 存成一般的浮點數陣列，移植後的程式沿用 GAS 的做法即可。

日後知識庫變大、需要在資料庫端搜尋時，再啟用 pgvector（Supabase：Database → Extensions → vector）並轉換欄位：
```sql
alter table isupport_v5.knowledge_base
  alter column embedding type extensions.vector(3072) using embedding::extensions.vector;
```
注意：pgvector 的索引（hnsw／ivfflat）最多支援 2000 維，3072 維需改用 `halfvec` 或降維。

## 更換 schema 名稱
- `schema.sql`：修改開頭的 `create schema` 與 `set search_path` 兩行
- 匯入時加上 `--schema 新名稱`
- bot 程式設定環境變數 `DB_SCHEMA=新名稱`

## 本機測試（不影響正式資料庫）
使用 Homebrew 的 Postgres 起一個暫時性資料庫：
```bash
B=/opt/homebrew/opt/postgresql@16/bin
T=$(mktemp -d)
$B/initdb -D $T/data -U postgres --auth=trust -E UTF8 --locale=C
$B/pg_ctl -D $T/data -o "-p 54329 -k $T -c listen_addresses=''" -l $T/log -w start
export DATABASE_URL="postgresql://postgres@/postgres?host=$T&port=54329"

psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/schema.sql
python3 db/import_sheets.py 試算表.xlsx

$B/pg_ctl -D $T/data -m fast stop && rm -rf $T   # 測試完移除
```

以去識別化資料（`2026.08.10_iSupport_V5.1_去識別化.xlsx`）測試的結果：11 張表筆數與試算表一致（Conversations 1,300、DoctorReviews 157…）；157 筆醫師評審皆能以 session 時間對回對話，時區正確；23 筆 embedding 與原始資料逐值相同；重複匯入會被拒絕。
