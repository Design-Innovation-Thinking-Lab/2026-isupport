// ═══════════════════════════════════════════════════════════════
// 管理與測試工具（GAS 中需在編輯器手動執行的函式）
//   node --env-file=.env.local scripts/tools.js <函式名稱> [參數]
//
//   importKnowledgeBase <chunks.json>  匯入知識庫（取代 Drive 的 CHUNKS_FILE_ID），含計算 embedding
//   fillMissingEmbeddings              補算缺少的 embedding
//   seedTestPatients                   放入 4 筆測試個案
//   backfillDisplayNames               回填 UserProfiles 的 LINE 暱稱
//   backfillConversationLabels         回填 Conversations 的暱稱與個案名稱
//   setupRoleColumn                    role 空白的使用者補為 family
//   healthCheck / writeDailyStats      手動執行 cron 工作
//   testConfig / testEmbedding / testRAG / testFullResponse / testStructureVisitReport / runFullTest
// ═══════════════════════════════════════════════════════════════

import { readFileSync } from "node:fs";
import { APP_VERSION, checkConfig, getConfig, sleep } from "../lib/config.js";
import { sql, T, values, kvGet, kvRemove } from "../lib/db.js";
import { getLineDisplayName } from "../lib/line.js";
import { buildSystemPrompt, callAI, getEmbedding, retrieveRelevantChunks } from "../lib/ai.js";
import { structureVisitReport } from "../lib/careworker.js";
import { _scopeLabel, healthCheck, writeDailyStats } from "../lib/bot.js";

const _floatArray = emb => emb || null;   // postgres.js 依欄位型別（float8[]）序列化陣列

// MIGRATION: 原本讀 Drive 檔案 CHUNKS_FILE_ID；改讀本機 JSON（同格式：{ chunks: [...] }）。
//   原本先清空再逐筆計算；這裡先算完 embedding，再於同一個交易中清空並寫入（中途失敗不會留下空的知識庫）。
async function importKnowledgeBase(jsonPath) {
  checkConfig();
  if (!jsonPath) throw new Error("請指定 chunks JSON 檔案路徑");
  const chunks = JSON.parse(readFileSync(jsonPath, "utf8")).chunks;

  console.log("開始匯入 " + chunks.length + " 個 chunks，含計算 embedding...");

  const rows = [];
  for (const [i, c] of chunks.entries()) {
    const embInput = c.chunk_id + " " + (c.tags || []).join(" ") + " " + c.text.substring(0, 500);
    const emb = await getEmbedding(embInput);

    console.log((i + 1) + "/" + chunks.length + " " + c.chunk_id +
      (emb ? " ✅ embedding " + emb.length + "維" : " ⚠️ embedding 失敗"));

    rows.push([
      c.chunk_id, c.module_number, c.module_title,
      c.lesson_number || 0, c.lesson_title, c.full_reference,
      c.tags.join(", "), c.word_count, c.text,
      emb
    ]);
  }

  await sql.begin(async tx => {
    await tx`delete from ${T.knowledge_base}`;
    console.log("已清空舊知識庫資料");
    for (const r of rows) {
      await tx`
        insert into ${T.knowledge_base} (chunk_id, module_number, module_title, lesson_number,
          lesson_title, full_reference, tags, word_count, text, embedding)
        values (${r[0]}, ${r[1]}, ${r[2]}, ${r[3]}, ${r[4]}, ${r[5]}, ${r[6]}, ${r[7]}, ${r[8]},
          ${_floatArray(r[9])})`;
    }
  });
  const withEmb = rows.filter(r => r[9]).length;
  console.log("✅ 匯入完成：" + rows.length + " chunks，" + withEmb + " 個有 embedding");
}

async function fillMissingEmbeddings() {
  checkConfig();
  const data = await values(sql`
    select chunk_id, module_number, module_title, lesson_number, lesson_title, full_reference,
           tags, word_count, text, embedding
    from ${T.knowledge_base} order by module_number, lesson_number, chunk_id`);
  if (data.length < 1) { console.log("知識庫空白"); return; }
  let filled = 0;

  for (const row of data) {
    if (row[9]) continue;
    const embInput = row[0] + " " + row[6] + " " + String(row[8]).substring(0, 500);
    const emb = await getEmbedding(embInput);
    if (emb) {
      await sql`update ${T.knowledge_base} set embedding = ${_floatArray(emb)} where chunk_id = ${row[0]}`;
      filled++;
      console.log("補算 " + row[0] + " ✅");
    }
    await sleep(200);
  }

  console.log("✅ 補算完成：" + filled + " 個 chunk");
}

/**
 * 【測試用】一鍵放入 4 筆假個案（執行一次即可）
 */
async function seedTestPatients() {
  const demos = [
    ["P001", "王奶奶（測試）", "", "",
     "82歲，中度失智，與兒子同住。高血壓、糖尿病。近兩週傍晚易躁動，重複詢問晚餐吃了沒；上週在浴室滑倒一次（無大礙）。上次建議：浴室加裝止滑墊、傍晚增加散步。", ""],
    ["P002", "林爺爺（測試）", "", "",
     "88歲，重度失智，獨居（女兒每週探視兩次）。心臟病史。時常忘記服藥，冰箱內常有過期食物；鄰居回報曾在巷口徘徊。上次建議：藥盒分裝＋電話提醒、評估走失手環。", ""],
    ["P003", "陳阿嬤（測試）", "", "",
     "75歲，輕度失智，與先生同住。無重大慢性病。近期情緒低落、不願參加原本喜歡的社區活動；夜間睡眠品質差。上次建議：白天增加光照活動、先生陪同回診評估憂鬱傾向。", ""],
    ["P004", "張伯伯（測試）", "", "",
     "79歲，中度失智，獨居（外籍看護日間照顧）。帕金森氏症。進食吞嚥變慢、體重下降兩公斤；對看護有時有攻擊性言語。上次建議：食物軟質化、記錄攻擊行為的前因情境。", ""]
  ];

  let added = 0;
  for (const d of demos) {
    const r = await sql`
      insert into ${T.patients} (patient_code, patient_name, family_user_ids, careworker_user_ids,
        note, created_at, alias, source)
      values (${d[0]}, ${d[1]}, ${d[2]}, ${d[3]}, ${d[4]}, ${new Date()}, '', '測試')
      on conflict (patient_code) do nothing`;
    added += r.count;
  }
  console.log("✅ 已放入 " + added + " 筆測試個案（已存在的略過）。");
}

async function backfillDisplayNames() {
  const data = await values(sql`select user_id, display_name from ${T.user_profiles} order by joined_at nulls last, user_id`);
  if (data.length < 1) { console.log("沒有用戶資料"); return; }

  let filled = 0, failed = 0;
  for (const r of data) {
    if (!r[0] || r[1]) continue;
    const name = await getLineDisplayName(String(r[0]));
    if (name) {
      await sql`update ${T.user_profiles} set display_name = ${name} where user_id = ${r[0]}`;
      await kvRemove(`profile_${r[0]}`);
      filled++;
    } else {
      failed++;
    }
    await sleep(120);
  }
  console.log(`✅ 暱稱回填完成：成功 ${filled} 筆，取不到 ${failed} 筆（可能已封鎖或非好友）`);
}

/**
 * 【v5.10b】回填舊紀錄
 * - user_name 空白 → 填 LINE 暱稱
 * - question_scope 有代碼但 scope_name 空白 → 填個案名稱
 * scope_source（決定方式）舊紀錄無法回推，維持空白
 */
async function backfillConversationLabels() {
  checkConfig();
  const rows = await values(sql`
    select id, user_id, user_name, question_scope, scope_name from ${T.conversations} order by id`);
  const names = {}, labels = {};
  let n1 = 0, n2 = 0;

  for (const [id, userId, userName, code, scopeName] of rows) {
    let newName = userName, newLabel = scopeName;
    if (!userName && userId) {
      const uid = String(userId);
      if (!(uid in names)) { names[uid] = (await getLineDisplayName(uid)) || ""; await sleep(50); }
      if (names[uid]) n1++;
      newName = names[uid];
    }
    if (!scopeName && code) {
      const c = String(code);
      if (!(c in labels)) labels[c] = await _scopeLabel(c);
      if (labels[c]) n2++;
      newLabel = labels[c];
    }
    // MIGRATION: 原本整欄寫回；這裡只更新有變動的列（結果相同）
    if (newName !== userName || newLabel !== scopeName) {
      await sql`update ${T.conversations} set user_name = ${newName}, scope_name = ${newLabel} where id = ${id}`;
    }
  }
  console.log(`✅ 回填完成：暱稱 ${n1} 列、個案名稱 ${n2} 列`);
}

async function setupRoleColumn() {
  const r = await sql`update ${T.user_profiles} set role = 'family' where role is null or role = ''`;
  console.log("✅ role 欄設定完成：" + r.count + " 列補為 family");
}

async function testConfig() {
  const cfg = getConfig();
  console.log("=== " + APP_VERSION + " 設定檢查 ===");
  console.log("LINE_TOKEN:      " + (cfg.lineToken    ? "✅" : "❌ 未設定"));
  console.log("CLAUDE_API_KEY:  " + (cfg.claudeApiKey ? "✅ 主要模型" : "❌ 未設定"));
  console.log("GEMINI_API_KEY:  " + (cfg.geminiApiKey ? "✅ 備用模型" : "❌ 未設定"));
  console.log("DATABASE_URL:    " + (cfg.databaseUrl ? "✅" : "❌ 未設定"));   // MIGRATION: 取代 SHEET_ID
  console.log("DUODUO_SHEET_ID: " + (cfg.duoduoSheetId ? "✅ " + cfg.duoduoSheetId : "❌ 未設定"));
  console.log("LINE_CHANNEL_SECRET: " + (process.env.LINE_CHANNEL_SECRET ? "✅" : "❌ 未設定"));
  console.log("照服員選單：     " + ((await kvGet("RICHMENU_CW_ID")) || "❌ 未建立"));
}

/** v5.10d：檢查 Embedding API（語意搜尋）回應狀態 */
async function testEmbedding() {
  const key = getConfig().geminiApiKey;
  console.log("GEMINI_API_KEY：" + (key ? "已設定（長度 " + key.length + "）" : "❌ 未設定"));
  if (!key) return;
  for (const model of ["gemini-embedding-001", "gemini-embedding-2-preview"]) {
    const res = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/" + model + ":embedContent?key=" + key, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: { parts: [{ text: "失智長輩晚上不睡覺" }] } })
      });
    const body = await res.text();
    let dims = "";
    try { dims = JSON.parse(body).embedding.values.length + " 維"; } catch (e) {}
    console.log(model + " → HTTP " + res.status + (dims ? "，" + dims : "\n" + body.substring(0, 500)));
  }
}

async function testRAG() {
  const testQuestions = [
    "媽媽半夜一直叫我怎麼辦", "爸爸不肯洗澡",
    "他一直說有人要偷他的東西", "我照顧到快崩潰了"
  ];
  console.log("=== RAG 測試 ===");
  for (const q of testQuestions) {
    const chunks = await retrieveRelevantChunks(q, 2);
    console.log(`"${q}" → ${chunks.map(c => `${c.chunkId}(${c.score})`).join(", ") || "無匹配"}`);
  }
}

async function testFullResponse() {
  const testMsg     = "媽媽半夜都不睡覺，一直起來走來走去，我真的累壞了";
  const fakeProfile = {
    patient_title: "媽媽", relationship: "子女",
    disease_stage: "中度", living_situation: "同住",
    age_range: "75–85歲", chronic_diseases: ["糖尿病", "高血壓"],
    onboarding_done: true
  };
  const chunks    = await retrieveRelevantChunks(testMsg, 2);
  const prompt    = await buildSystemPrompt(chunks, fakeProfile);
  const response  = await callAI(prompt, [], testMsg);
  console.log("命中 chunks：" + chunks.map(c => c.chunkId).join(", "));
  console.log(`模型：${response.model} / tokens: ${response.totalTokens}`);
  console.log("\n回應：\n" + response.text);
}

/** v5.10：服務回報整理測試（不寫入、不推播） */
async function testStructureVisitReport() {
  const fake = { code: "TEST", name: "測試奶奶",
    services: ["BA02 基本日常照顧", "BA07 沐浴及洗頭", "BA20 陪伴服務"] };
  const raw = "今天幫阿嬤洗澡洗頭，她一開始不太願意後來還好。午餐吃半碗，水喝比較少。" +
              "她說昨晚沒睡好一直起來。下午陪她聊天，有說她女兒偷她的錢，講了好幾次。右腳踝有點腫。";
  const s = await structureVisitReport(fake, raw);
  console.log(s.text);
}

async function runFullTest() {
  console.log("═".repeat(50));
  console.log("失智照顧小幫手 " + APP_VERSION + " ── 完整系統測試");
  console.log("═".repeat(50));
  await testConfig();
  await healthCheck();
  await testRAG();
  console.log("═".repeat(50));
}

const TOOLS = { importKnowledgeBase, fillMissingEmbeddings, seedTestPatients, backfillDisplayNames,
  backfillConversationLabels, setupRoleColumn, healthCheck, writeDailyStats, testConfig, testEmbedding,
  testRAG, testFullResponse, testStructureVisitReport, runFullTest };

const [name, ...args] = process.argv.slice(2);
try {
  if (!TOOLS[name]) {
    console.log("用法：node scripts/tools.js <" + Object.keys(TOOLS).join("|") + "> [參數]");
    process.exitCode = 1;
  } else {
    await TOOLS[name](...args);
  }
} finally {
  await sql.end();
}
