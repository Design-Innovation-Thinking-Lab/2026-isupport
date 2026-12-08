// ═══════════════════════════════════════════════════════════════
// MIGRATION: 取代 GAS §4 Sheet 結構管理（SpreadsheetApp）與 CacheService / PropertiesService
// - 資料表由 db/schema.sql 建立，程式不再自動建表／補欄位
// - CacheService 與執行時寫入的指令碼屬性 → isupport_v5.kv（key, value jsonb, expires_at）
// ═══════════════════════════════════════════════════════════════

import postgres from "postgres";

export const DB_SCHEMA = process.env.DB_SCHEMA || "isupport_v5";

const url = _stripPoolerParams(process.env.DATABASE_URL ?? process.env.POSTGRES_URL);

// Vercel 的 Supabase 整合給的 POSTGRES_URL 帶有 supa=…、pgbouncer=true；postgres.js 會把不認得的
// 參數當成連線參數送給伺服器而被拒絕，這裡先移除
function _stripPoolerParams(u) {
  if (!u) return u;
  return u.replace(/([?&])(supa|pgbouncer)=[^&]*/g, "$1").replace(/&&+/g, "&").replace(/\?&/, "?").replace(/[?&]$/, "");
}

function _isLocal(u) {
  try {
    const h = new URL(u).hostname;
    return h === "" || h === "localhost" || h === "127.0.0.1" || h === "[::1]";
  } catch (e) {
    return false;
  }
}

// Supabase Transaction pooler：不能用 prepared statements；每個 function instance 只開少量連線
const options = {
  prepare: false,
  max: 3,
  idle_timeout: 20,
  connect_timeout: 15,
  types: {
    // numeric（cost_usd 等）預設回傳字串；GAS 讀到的是數字，這裡轉回 Number
    numeric: { to: 1700, from: [1700], serialize: x => String(x), parse: x => parseFloat(x) }
  }
};
if (url && !_isLocal(url) && !/[?&]sslmode=/.test(url)) options.ssl = "require";

export const sql = postgres(url, options);

/** 帶 schema 的資料表名稱：T.user_profiles → "isupport_v5"."user_profiles" */
export const T = Object.fromEntries(
  ["user_profiles", "knowledge_base", "conversations", "error_log", "stats", "feedback",
   "patients", "visit_logs", "general_questions", "group_checkins", "doctor_reviews", "kv", "line_groups"]
    .map(t => [t, sql(DB_SCHEMA + "." + t)])
);

/**
 * 查詢結果 → 二維陣列（欄位順序同 select），null 轉成 ""。
 * 等同 GAS 的 getRange().getValues()（空白儲存格是 ""），讓 r[0]、r[PCOL.x] 這類寫法維持不變。
 */
export async function values(query) {
  const rows = await query.values();
  return rows.map(r => r.map(v => (v === null || v === undefined) ? "" : v));
}

// ── kv：CacheService / PropertiesService 的替代 ──
// 值一律存成字串（與 CacheService 相同，呼叫端自行 JSON.stringify / JSON.parse）。
// ttlSeconds 為 null → 不過期（取代 PropertiesService）。

export async function kvGet(key) {
  const rows = await sql`
    select value from ${T.kv}
    where key = ${key} and (expires_at is null or expires_at > now())`;
  return rows.length ? rows[0].value : null;
}

export async function kvPut(key, value, ttlSeconds) {
  const expiresAt = ttlSeconds == null ? null : new Date(Date.now() + ttlSeconds * 1000);
  await sql`
    insert into ${T.kv} (key, value, expires_at)
    values (${key}, ${sql.json(value)}, ${expiresAt})
    on conflict (key) do update set value = excluded.value, expires_at = excluded.expires_at`;
}

export async function kvRemove(key) {
  await sql`delete from ${T.kv} where key = ${key}`;
}
