// ═══════════════════════════════════════════════════════════════
// 失智照顧小幫手 LINE Bot  ── v5.10（照服員實驗版）
// 知識來源：WHO iSupport for Dementia, 2019
// 架構：Vercel Functions + Supabase Postgres + LINE Messaging API + Claude API / Gemini API + RAG
// 移植自 GAS 版 失智小幫手LINEBot_GAS_v5.10.gs（版本沿革見原檔檔頭）
// 對應：GAS §1 常數定義、§2 設定管理
// ═══════════════════════════════════════════════════════════════

export const APP_VERSION = "v5.10";

// ═══════════════════════════════════════════════════════════════
// 1. 常數定義
// ═══════════════════════════════════════════════════════════════

// MIGRATION: SHEET_NAMES 改為 Postgres 資料表名稱（schema 見 db/schema.sql）。
// 工作表名稱保留在註解，方便對照。
export const SHEET_NAMES = {
  KNOWLEDGE_BASE:    "knowledge_base",     // KnowledgeBase
  USER_PROFILES:     "user_profiles",      // UserProfiles
  CONVERSATIONS:     "conversations",      // Conversations
  ERROR_LOG:         "error_log",          // ErrorLog
  STATS:             "stats",              // Stats
  FEEDBACK:          "feedback",           // Feedback
  PATIENTS:          "patients",           // Patients
  VISIT_LOGS:        "visit_logs",         // VisitLogs
  GENERAL_QUESTIONS: "general_questions",  // GeneralQuestions（v5.10）
  GROUP_CHECKINS:    "group_checkins"      // GroupCheckins（v5.10：群組「報到」取得 UID）
};

// v5.10：表頭定義集中管理（欄位順序 = 資料表欄位順序）
export const HEADERS = {
  CONVERSATIONS: ["timestamp", "user_id", "user_name", "user_message", "bot_response",
    "chunks_used", "rag_mode", "response_mode", "response_time_ms",
    "input_tokens", "output_tokens", "total_tokens", "cost_usd", "cost_twd",
    "question_scope",                                    // v5.10：個案代碼 / general / 空白
    "scope_name",                                        // v5.10b：個案名稱 / 一般問題
    "scope_source"],                                     // v5.10b：對象怎麼決定的
  PATIENTS: ["patient_code", "patient_name", "family_user_ids",
    "careworker_user_ids", "note", "created_at",
    // v5.10 擴充（G 欄起）
    "alias", "source", "birth_ym", "dementia_stage", "living_situation",
    "medical_history", "family_relation", "behavior", "care_arrangement",
    "services", "schedule", "careworker_names", "updated_at"],
  VISIT_LOGS: ["timestamp", "patient_code", "patient_name",
    "careworker_id", "careworker_name", "observation",
    // v5.10 擴充（G 欄起）
    "report_id", "structured_text", "structured_json", "confirm_status", "confirmed_at"],
  GENERAL_QUESTIONS: ["timestamp", "careworker_id", "careworker_name",
    "question", "response_mode", "bot_reply", "chunks_used"],
  GROUP_CHECKINS: ["timestamp", "group_id", "user_id", "display_name"]
};

// Patients 欄位索引（0 起算），讀寫時統一用這個
export const PCOL = {};
HEADERS.PATIENTS.forEach((h, i) => { PCOL[h] = i; });
export const VCOL = {};
HEADERS.VISIT_LOGS.forEach((h, i) => { VCOL[h] = i; });

export const ERROR_LEVELS = {
  INFO:     "ℹ️ INFO",
  WARN:     "⚠️ WARN",
  ERROR:    "❌ ERROR",
  CRITICAL: "🚨 CRITICAL"
};

// Q1 選項 → 稱謂 & 關係對照表
export const PATIENT_TITLE_MAP = {
  "照顧爸爸": { title: "爸爸", relationship: "子女"   },
  "照顧媽媽": { title: "媽媽", relationship: "子女"   },
  "照顧阿公": { title: "阿公", relationship: "孫子女" },
  "照顧阿嬤": { title: "阿嬤", relationship: "孫子女" },
  "照顧先生": { title: "先生", relationship: "配偶"   },
  "照顧太太": { title: "太太", relationship: "配偶"   },
  "其他":     { title: "他/她", relationship: "其他"  }
};

// 慢性病選項（Q4b）
export const CHRONIC_DISEASES = [
  "糖尿病", "高血壓", "心臟病",
  "腎臟病", "帕金森氏症", "憂鬱／焦慮"
];

// Onboarding 問卷定義（Q4b 動態產生，見 _sendQ4B）
export const ONBOARDING = {
  Q1: {
    text: "你好！我是失智照顧小幫手 💙\n\n在開始之前，想先多認識你一點，這樣我才能給你更合適的建議。\n\n你現在在照顧誰？",
    options: ["照顧爸爸", "照顧媽媽", "照顧阿公", "照顧阿嬤", "照顧先生", "照顧太太", "其他"]
  },
  Q2: {
    text: "好的，謝謝你告訴我 🙏\n\n目前大約是哪個階段？",
    options: ["輕度（還能溝通，但記性變差）", "中度（需要協助日常生活）", "重度（需要全面照顧）", "不確定"]
  },
  Q3: {
    text: "你們目前的居住狀況是？",
    options: ["同住", "住附近（每天往返）", "遠距（不同城市）"]
  },
  Q4A: {
    text: "最後兩個小問題，方便的話回答一下，不方便跳過也沒關係 😊\n\n照顧對象大約幾歲？",
    options: ["65歲以下", "65–75歲", "75–85歲", "85歲以上", "跳過"]
  }
  // Q4B：動態多選，見 _sendQ4B()
};

// RAG 關鍵詞對照表
export const KEYWORD_MAP = {
  "失智": "isupport_m1_l0", "失智症": "isupport_m1_l0",
  "阿茲海默": "isupport_m1_l0", "dementia": "isupport_m1_l0",
  "病情": "isupport_m1_l0", "診斷": "isupport_m1_l0",
  "症狀": "isupport_m1_l0", "退化": "isupport_m1_l0",
  "照顧者": "isupport_m2_l1", "照顧心情": "isupport_m2_l1",
  "角色轉變": "isupport_m2_l1", "悲傷": "isupport_m2_l1",
  "難過": "isupport_m2_l1", "接受": "isupport_m2_l1",
  "溝通": "isupport_m2_l2", "說話": "isupport_m2_l2",
  "表達": "isupport_m2_l2", "聽不懂": "isupport_m2_l2",
  "不理解": "isupport_m2_l2", "語言": "isupport_m2_l2",
  "決定": "isupport_m2_l3", "自主": "isupport_m2_l3",
  "法律": "isupport_m2_l3", "未來規劃": "isupport_m2_l3",
  "同意": "isupport_m2_l3",
  "幫助": "isupport_m2_l4", "支持": "isupport_m2_l4",
  "資源": "isupport_m2_l4", "社區": "isupport_m2_l4",
  "壓力": "isupport_m3_l1", "疲憊": "isupport_m3_l1",
  "累": "isupport_m3_l1", "放鬆": "isupport_m3_l1",
  "喘息": "isupport_m3_l1", "自我照顧": "isupport_m3_l1",
  "身心俱疲": "isupport_m3_l1",
  "休閒": "isupport_m3_l2", "活動": "isupport_m3_l2",
  "興趣": "isupport_m3_l2", "開心": "isupport_m3_l2",
  "想法": "isupport_m3_l3", "思考方式": "isupport_m3_l3",
  "心態": "isupport_m3_l3", "負面思考": "isupport_m3_l3",
  "吃飯": "isupport_m4_l1", "飲食": "isupport_m4_l1",
  "不吃": "isupport_m4_l1", "吞嚥": "isupport_m4_l1",
  "食慾": "isupport_m4_l1",
  "喝水": "isupport_m4_l2", "脫水": "isupport_m4_l2",
  "營養": "isupport_m4_l2",
  "廁所": "isupport_m4_l3", "大小便": "isupport_m4_l3",
  "失禁": "isupport_m4_l3", "尿失禁": "isupport_m4_l3",
  "洗澡": "isupport_m4_l4", "不洗澡": "isupport_m4_l4",
  "個人衛生": "isupport_m4_l4", "穿衣": "isupport_m4_l4",
  "梳洗": "isupport_m4_l4",
  "日常": "isupport_m4_l5", "安排": "isupport_m4_l5",
  "例行": "isupport_m4_l5",
  "行為問題": "isupport_m5_l1", "行為改變": "isupport_m5_l1",
  "BPSD": "isupport_m5_l1",
  "忘記": "isupport_m5_l2", "記憶": "isupport_m5_l2",
  "重複問": "isupport_m5_l2", "一直問": "isupport_m5_l2",
  "記憶喪失": "isupport_m5_l2", "搞不清楚": "isupport_m5_l2",
  "攻擊": "isupport_m5_l3", "暴力": "isupport_m5_l3",
  "打人": "isupport_m5_l3", "發怒": "isupport_m5_l3",
  "生氣": "isupport_m5_l3", "激動": "isupport_m5_l3",
  "吼叫": "isupport_m5_l3",
  "憂鬱": "isupport_m5_l4", "焦慮": "isupport_m5_l4",
  "冷漠": "isupport_m5_l4", "情緒低落": "isupport_m5_l4",
  "不想動": "isupport_m5_l4", "哭": "isupport_m5_l4",
  "睡眠": "isupport_m5_l5", "睡不著": "isupport_m5_l5",
  "半夜": "isupport_m5_l5", "日夜顛倒": "isupport_m5_l5",
  "黃昏症候群": "isupport_m5_l5", "不睡覺": "isupport_m5_l5",
  "幻覺": "isupport_m5_l6", "看到": "isupport_m5_l6",
  "妄想": "isupport_m5_l6", "懷疑": "isupport_m5_l6",
  "偷東西": "isupport_m5_l6",
  "重複行為": "isupport_m5_l7", "一直重複": "isupport_m5_l7",
  "反覆": "isupport_m5_l7",
  "亂走": "isupport_m5_l8", "走失": "isupport_m5_l8",
  "迷路": "isupport_m5_l8", "外出": "isupport_m5_l8",
  "徘徊": "isupport_m5_l8",
  "判斷力": "isupport_m5_l9", "危險行為": "isupport_m5_l9",
  "安全": "isupport_m5_l9"
};

// ═══════════════════════════════════════════════════════════════
// 2. 設定管理
// MIGRATION: 指令碼屬性（PropertiesService）→ 環境變數，名稱與預設值不變。
//   SHEET_ID 不再需要，改由 DATABASE_URL（或 POSTGRES_URL）指定資料庫。
//   執行時寫入的屬性（RICHMENU_DEFAULT_ID、RICHMENU_CW_ID、NOTIFIED_CAREWORKERS）改存 kv 資料表。
// ═══════════════════════════════════════════════════════════════

export function getConfig() {
  const env = process.env;
  return {
    lineToken:         env.LINE_TOKEN,
    geminiApiKey:      env.GEMINI_API_KEY,
    claudeApiKey:      env.CLAUDE_API_KEY,
    databaseUrl:       env.DATABASE_URL ?? env.POSTGRES_URL,          // MIGRATION: 取代 sheetId
    duoduoSheetId:     env.DUODUO_SHEET_ID || "",                     // v5.10
    botName:           env.BOT_NAME || "失智照顧小幫手",
    maxHistory:        parseInt(env.MAX_HISTORY || "6"),
    enableErrorNotify: env.ENABLE_ERROR_NOTIFY === "true",
    adminUserId:       env.ADMIN_USER_ID || ""
  };
}

export function checkConfig() {
  const cfg = getConfig();
  const required = ["lineToken", "databaseUrl"];   // MIGRATION: sheetId → databaseUrl
  if (!cfg.claudeApiKey && !cfg.geminiApiKey) {
    required.push("claudeApiKey 或 geminiApiKey");
  }
  const missing = required.filter(k => !cfg[k]);
  if (missing.length) throw new Error("缺少必要的指令碼屬性：" + missing.join(", "));
  return cfg;
}

// ═══════════════════════════════════════════════════════════════
// MIGRATION: Utilities.formatDate / Utilities.sleep 的替代品
// Vercel 在 UTC 執行，日期一律以 Asia/Taipei 計算（與 GAS 專案時區相同）。
// 只支援本程式用到的格式字元：yyyy yy MM dd HH mm ss
// ═══════════════════════════════════════════════════════════════

export function formatDate(date, timeZone, fmt) {
  const parts = {};
  new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit"
  }).formatToParts(date).forEach(p => { parts[p.type] = p.value; });
  const map = { yyyy: parts.year, yy: parts.year.slice(-2), MM: parts.month, dd: parts.day,
                HH: parts.hour, mm: parts.minute, ss: parts.second };
  return fmt.replace(/yyyy|yy|MM|dd|HH|mm|ss/g, t => map[t]);
}

export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
