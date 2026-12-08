-- 失智症小幫手（v5 chatbot）資料庫 schema
-- 來源：GAS v5.10 試算表的 10 張工作表（欄位依 HEADERS / getOrCreate*Sheet 定義）＋ DoctorReviews
-- 每張工作表一對一對應一張資料表，欄位名稱與順序沿用試算表。
-- 另有 kv 表（檔尾），取代 GAS 的 CacheService 與執行時寫入的指令碼屬性。
--
-- 執行方式（使用非 pooled 連線，例如 POSTGRES_URL_NON_POOLING 或 Session pooler）：
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/schema.sql
--
-- 更換 schema 名稱：只需修改下面兩行的 isupport_v5（匯入腳本另以 --schema 指定）。
-- 不需要任何擴充套件（不使用 pgvector，見 knowledge_base 的說明）。

create schema if not exists isupport_v5;
set search_path to isupport_v5;

-- ── UserProfiles：使用者基本資料（onboarding 5 題、角色、跨對話記憶摘要） ──
create table if not exists user_profiles (
  user_id              text primary key,
  patient_title        text,
  relationship         text,
  disease_stage        text,
  living_situation     text,
  age_range            text,
  chronic_diseases     text,          -- 逗號分隔，沿用試算表格式
  joined_at            timestamptz,
  onboarding_done      boolean,
  conversation_summary text,          -- 試算表 J 欄：bot 自動產生的照顧情境摘要
  role                 text,          -- family / careworker
  display_name         text           -- LINE 暱稱（可識別個資）
);

-- ── KnowledgeBase：iSupport 教材 chunk 與 embedding ──
-- embedding：gemini-embedding-001，3072 維，存成一般的浮點數陣列。
-- 沿用 GAS 做法：程式讀出全部 chunk，在程式內計算 cosine 相似度（23 筆，計算時間可忽略）。
-- 若日後知識庫變大、需要在資料庫端搜尋，再啟用 pgvector 並轉換欄位：
--   alter table knowledge_base alter column embedding type extensions.vector(3072) using embedding::extensions.vector;
create table if not exists knowledge_base (
  chunk_id        text primary key,
  module_number   integer,
  module_title    text,
  lesson_number   integer,
  lesson_title    text,
  full_reference  text,
  tags            text,
  word_count      integer,
  text            text,
  embedding       double precision[]
);

-- ── Conversations：每一輪對話 ──
create table if not exists conversations (
  id               bigint generated always as identity primary key,
  "timestamp"      timestamptz not null,
  user_id          text,
  user_name        text,
  user_message     text,
  bot_response     text,
  chunks_used      text,              -- 逗號分隔的 chunk_id
  rag_mode         text,              -- direct / context
  response_mode    text,              -- chat / advice / fallback / briefing / report / scope / reply
  response_time_ms integer,
  input_tokens     integer,
  output_tokens    integer,
  total_tokens     integer,
  cost_usd         numeric,
  cost_twd         numeric,
  question_scope   text,              -- 個案代碼 / general / 空白
  scope_name       text,
  scope_source     text
);
create index if not exists conversations_user_time_idx on conversations (user_id, "timestamp");

-- ── ErrorLog：系統日誌 ──
create table if not exists error_log (
  id          bigint generated always as identity primary key,
  "timestamp" timestamptz not null,
  level       text,
  function    text,
  message     text,
  details     text                    -- JSON 字串，沿用試算表格式
);

-- ── Stats：每日統計（writeDailyStats） ──
create table if not exists stats (
  date            date primary key,
  total_messages  integer,
  unique_users    integer,
  avg_response_ms integer,
  top_topics      text,
  input_tokens    integer,
  output_tokens   integer,
  total_tokens    integer,
  total_cost_usd  numeric,
  total_cost_twd  numeric
);

-- ── Feedback：使用者回饋 ──
create table if not exists feedback (
  id                   bigint generated always as identity primary key,
  "timestamp"          timestamptz not null,
  user_id              text,
  conv_row_id          text,
  user_message_preview text,
  response_mode        text,          -- advice / survey / improve
  rating               text,          -- 試算表中混有數字（1/0/-1、1–5）與文字（理解力、流暢度…），保留原值
  feedback_type        text
);

-- ── Patients：個案名單與照服員授權 ──
create table if not exists patients (
  patient_code        text primary key,
  patient_name        text,
  family_user_ids     text,           -- 逗號分隔的 LINE UID
  careworker_user_ids text,           -- 逗號分隔的 LINE UID（照服員授權名單）
  note                text,
  created_at          timestamptz,
  alias               text,
  source              text,
  birth_ym            text,
  dementia_stage      text,
  living_situation    text,
  medical_history     text,
  family_relation     text,
  behavior            text,
  care_arrangement    text,
  services            text,
  schedule            text,
  careworker_names    text,
  updated_at          timestamptz
);

-- ── VisitLogs：照服員服務回報 ──
create table if not exists visit_logs (
  id              bigint generated always as identity primary key,
  "timestamp"     timestamptz not null,
  patient_code    text,
  patient_name    text,
  careworker_id   text,
  careworker_name text,
  observation     text,
  report_id       text,
  structured_text text,
  structured_json text,               -- JSON 字串，沿用試算表格式
  confirm_status  text,               -- 待確認 / 已確認
  confirmed_at    timestamptz
);

-- ── GeneralQuestions：照服員「一般問題」 ──
create table if not exists general_questions (
  id              bigint generated always as identity primary key,
  "timestamp"     timestamptz not null,
  careworker_id   text,
  careworker_name text,
  question        text,
  response_mode   text,
  bot_reply       text,
  chunks_used     text
);

-- ── GroupCheckins：群組報到 ──
create table if not exists group_checkins (
  id           bigint generated always as identity primary key,
  "timestamp"  timestamptz not null,
  group_id     text,
  user_id      text,
  display_name text
);

-- ── DoctorReviews：醫師評審（非 GAS 建立，但存在於同一份試算表） ──
create table if not exists doctor_reviews (
  review_id   text primary key,
  session_id  text,                   -- 使用者 UID＋對話開始時間（epoch ms）
  reviewer    text,
  rating      integer,
  comment     text,
  reviewed_at timestamptz
);

-- ── kv：取代 GAS CacheService 與執行時寫入的指令碼屬性（非試算表資料，匯入腳本不處理） ──
-- 快取：session_<uid>、profile_<uid>、onboard_<uid>、pending_scope_/pending_report_/pending_amend_<uid>、
--       dispname_<uid>、advice_count_<uid>（expires_at = 寫入時間 + 原本的 TTL）
-- 屬性：RICHMENU_DEFAULT_ID、RICHMENU_CW_ID、NOTIFIED_CAREWORKERS（expires_at 為 null，不過期）
-- 讀取時忽略已過期的列；寫入一律 upsert。
create table if not exists kv (
  key        text primary key,
  value      jsonb not null,
  expires_at timestamptz
);

-- ── line_groups：小幫手所在的 LINE 群組＝機構（多機構版，非 GAS 試算表） ──
-- 小幫手被加入群組時新增一列（名稱由 LINE API 取得）；管理後台（/admin）設定機構名稱、試算表、
-- 個案代碼前綴與通知對象。群組有人報到或後台按「立即同步」時讀取 sheet_id 的試算表。
create table if not exists line_groups (
  group_id         text primary key,
  group_name       text,                 -- LINE 群組名稱（後台開啟時更新）
  picture_url      text,
  joined_at        timestamptz,
  left_at          timestamptz,          -- 被移出群組的時間（不刪除，保留設定）
  org_name         text,                 -- 機構名稱（寫進 patients.source）
  sheet_id         text,                 -- 機構試算表 ID（需設為「知道連結的任何人可以檢視」）
  code_prefix      text unique,          -- 個案代碼前綴，例如 DD → DD01、DD02；有個案後不可修改
  notify_user_ids  text,                 -- 逗號分隔的 LINE UID：同步有問題時推播給誰（空白 → ADMIN_USER_ID）
  last_sync_at     timestamptz,
  last_sync_result text
);

-- ── 所有資料表啟用 RLS（不設 policy）──
-- 程式以資料表擁有者（postgres）連線，不受影響；Data API 的 anon／authenticated 角色則完全讀寫不到。
do $$ declare t text; begin
  for t in select tablename from pg_tables where schemaname = current_schema() loop
    execute format('alter table %I.%I enable row level security', current_schema(), t);
  end loop;
end $$;
