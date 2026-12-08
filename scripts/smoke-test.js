// ═══════════════════════════════════════════════════════════════
// 本機端對端冒煙測試（不連任何外部服務）
//   node scripts/smoke-test.js
//
// 1. 用 Homebrew Postgres 起一個暫時性資料庫，套用 db/schema.sql
//    （有設定 SMOKE_XLSX 時，另用 db/import_sheets.py 匯入去識別化範例資料）
// 2. 把 globalThis.fetch 換成假的：LINE API 一律回 200 {}；Claude / Gemini 回傳格式與真實 API 相同的固定內容
// 3. 以正確簽章呼叫 api/webhook.js 的 POST，走完家屬與照服員的主要流程，檢查回覆與資料表
//    多機構：群組加入／離開、管理後台（api/admin.js）、報到後下載假的 Google 試算表並同步
// 4. 結束（含失敗）時停止並刪除暫時資料庫
//
// 環境變數：PG_BIN（預設 /opt/homebrew/opt/postgresql@16/bin）、SMOKE_TMPDIR（預設系統暫存目錄）、
//          SMOKE_XLSX（選用，範例 .xlsx 路徑）
// ═══════════════════════════════════════════════════════════════

import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PG_BIN = process.env.PG_BIN || "/opt/homebrew/opt/postgresql@16/bin";
const TMP = process.env.SMOKE_TMPDIR || os.tmpdir();
const XLSX = process.env.SMOKE_XLSX || "";
const SECRET = "smoke-channel-secret";

const FAMILY = "U" + "a".repeat(32);
const CW     = "U" + "b".repeat(32);
const MEMBER = "U" + "c".repeat(32);
const GROUP  = "C" + "d".repeat(32);
const GROUP2 = "C" + "e".repeat(32);
const MEMBER3 = "U" + "f".repeat(32);
const GROUP_NAMES = { [GROUP]: "朵朵督導群", [GROUP2]: "長照站群組" };
const SHEETS = {};                                   // 假的 Google 試算表：ID → xlsx Buffer（main 裡填入）
const SHEET_OK = "SmokeSheetGood000000000001", SHEET_BAD = "SmokeSheetBad0000000000001",
      SHEET_PRIVATE = "SmokeSheetPrivate000000001";

const STUB_EMBEDDING = Array.from({ length: 3072 }, (_, i) => Math.sin(i + 1));

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "  ✓" : "  ✗"} ${name}${!ok && detail !== undefined ? "  → " + JSON.stringify(detail).slice(0, 400) : ""}`);
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", cwd: ROOT, ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} 失敗：\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on("error", reject);
  });
}

// ── 假的 fetch ──────────────────────────────────────────────────
const calls = [];
const jsonResponse = obj => new Response(JSON.stringify(obj), { status: 200, headers: { "content-type": "application/json" } });

function claudeMessage(text) {
  return { id: "msg_smoke", type: "message", role: "assistant", model: "claude-haiku-4-5-20251001",
    content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null,
    usage: { input_tokens: 1200, output_tokens: 150 } };
}

function claudeReply(req) {
  if (!req.system) {                                   // callAISimple
    const p = req.messages[0].content;
    if (p.includes("居家服務紀錄助理")) {
      return claudeMessage(JSON.stringify({ services_done: ["BA07 沐浴及洗頭"], mood: "精神不錯",
        eating: "午餐吃半碗", sleep: "", toileting: p.includes("解便") ? "有解便一次" : "", behavior: "",
        physical: "右腳踝有點腫", abnormal: "右腳踝腫脹", follow_up: "轉知家屬", need_confirm: "" }));
    }
    return claudeMessage("照顧者詢問媽媽夜間不睡，bot 建議白天曬太陽與固定睡前流程。");
  }
  if (req.messages[req.messages.length - 1].content === "請產生交班摘要") {
    return claudeMessage("📋 測試奶奶｜出發前摘要\n🩺 基本狀況：穩定\n📈 近期變化：右腳踝腫（照服員回報）");
  }
  return claudeMessage(JSON.stringify({ mode: "advice", clarify: "", reply: "",
    empathy: "半夜一直被叫醒真的很累。", reason: "日夜節律改變是常見原因（iSupport M5-L5）。",
    steps: ["白天多帶她曬太陽", "睡前固定同一套流程"], footer: "" }));
}

async function stubFetch(url, opt = {}) {
  url = String(url);
  const json = typeof opt.body === "string" ? JSON.parse(opt.body) : null;
  calls.push({ url, method: String(opt.method || "GET").toUpperCase(), json });
  if (url.startsWith("https://api.line.me/") || url.startsWith("https://api-data.line.me/")) {
    if (url.includes("/v2/bot/profile/")) return jsonResponse({ displayName: "測試暱稱", userId: url.split("/").pop() });
    if (url.includes("/member/")) return jsonResponse({ displayName: "小美", userId: url.split("/").pop() });
    if (url.endsWith("/summary")) {
      const id = url.split("/")[6];
      return jsonResponse({ groupId: id, groupName: GROUP_NAMES[id] || "某群組", pictureUrl: "https://example.invalid/p.jpg" });
    }
    return jsonResponse({});
  }
  if (url.startsWith("https://docs.google.com/spreadsheets/d/")) {
    const id = url.split("/")[5];
    return SHEETS[id] ? new Response(SHEETS[id], { status: 200 })
      : new Response("<html>請登入 Google</html>", { status: 200, headers: { "content-type": "text/html" } });
  }
  if (url === "https://api.anthropic.com/v1/messages") return jsonResponse(claudeReply(json));
  if (url.includes(":embedContent")) {
    return jsonResponse({ embedding: { values: STUB_EMBEDDING } });
  }
  if (url.includes(":generateContent")) {
    return jsonResponse({ candidates: [{ content: { role: "model", parts: [{ text: "{\"mode\":\"chat\",\"reply\":\"好\"}" }] } }],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10 } });
  }
  throw new Error("smoke test：未預期的網路呼叫 " + url);
}

// ── 最小 xlsx 產生器：{ 分頁: 二維字串陣列 } → 不壓縮的 zip，只含 lib/orgsheet.js 讀取器需要的檔案 ──
function makeXlsx(sheets) {
  const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const col = i => { let s = ""; for (i++; i; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + (i - 1) % 26) + s; return s; };
  const names = Object.keys(sheets);
  const files = {
    "xl/workbook.xml": "<workbook><sheets>" +
      names.map((n, i) => `<sheet name="${esc(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("") + "</sheets></workbook>",
    "xl/_rels/workbook.xml.rels": "<Relationships>" +
      names.map((n, i) => `<Relationship Id="rId${i + 1}" Target="worksheets/sheet${i + 1}.xml"/>`).join("") + "</Relationships>"
  };
  names.forEach((n, i) => {
    files[`xl/worksheets/sheet${i + 1}.xml`] = "<worksheet><sheetData>" + sheets[n].map((row, r) =>
      `<row r="${r + 1}">` + row.map((v, c) => v === "" ? "" :
        `<c r="${col(c)}${r + 1}" t="inlineStr"><is><t>${esc(v)}</t></is></c>`).join("") + "</row>").join("") +
      "</sheetData></worksheet>";
  });
  const parts = [], central = [];
  let off = 0;
  for (const [name, text] of Object.entries(files)) {
    const nb = Buffer.from(name), data = Buffer.from(text);
    const lh = Buffer.alloc(30), ch = Buffer.alloc(46);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nb.length, 26);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nb.length, 28);
    ch.writeUInt32LE(off, 42);
    parts.push(lh, nb, data); central.push(ch, nb);
    off += 30 + nb.length + data.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, end]);
}

// ── LINE 事件 ───────────────────────────────────────────────────
let seq = 0;
const base = source => ({ replyToken: "rt" + (++seq), source, timestamp: Date.now(), mode: "active",
  webhookEventId: "ev" + seq, deliveryContext: { isRedelivery: false } });
const user = id => ({ type: "user", userId: id });
const follow   = id => ({ type: "follow", ...base(user(id)) });
const postback = (id, data) => ({ type: "postback", postback: { data }, ...base(user(id)) });
const text     = (id, t) => ({ type: "message", message: { type: "text", id: String(seq), text: t }, ...base(user(id)) });

async function main() {
  const dir = mkdtempSync(path.join(TMP, "isupport-smoke-"));
  const port = await freePort();
  let sql = null, started = false;
  const cleanup = () => {
    if (started) spawnSync(`${PG_BIN}/pg_ctl`, ["-D", dir + "/data", "-m", "immediate", "stop"], { encoding: "utf8" });
    started = false;
    rmSync(dir, { recursive: true, force: true });
  };
  process.on("SIGINT", () => { cleanup(); process.exit(130); });

  try {
    console.log(`暫時資料庫：${dir}（port ${port}）`);
    run(`${PG_BIN}/initdb`, ["-D", dir + "/data", "-U", "postgres", "--auth=trust", "-E", "UTF8", "--locale=C"]);
    run(`${PG_BIN}/pg_ctl`, ["-D", dir + "/data", "-o", `-p ${port} -k ${dir} -c listen_addresses=127.0.0.1`,
      "-l", dir + "/log", "-w", "start"]);
    started = true;
    const url = `postgres://postgres@127.0.0.1:${port}/postgres`;
    run(`${PG_BIN}/psql`, [url, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-f", "db/schema.sql"]);
    if (XLSX) {
      console.log(run("python3", ["db/import_sheets.py", XLSX],
        { env: { ...process.env, DATABASE_URL: url, PATH: PG_BIN + ":" + process.env.PATH } }));
    }

    Object.assign(process.env, { DATABASE_URL: url, LINE_TOKEN: "smoke-line-token", LINE_CHANNEL_SECRET: SECRET,
      CLAUDE_API_KEY: "smoke-claude", GEMINI_API_KEY: "smoke-gemini", CRON_SECRET: "smoke-cron", ADMIN_USER_ID: "" });
    globalThis.fetch = stubFetch;

    const { POST, GET } = await import("../api/webhook.js");
    ({ sql } = await import("../lib/db.js"));
    const { T } = await import("../lib/db.js");
    const dailyStats = await import("../api/cron/daily-stats.js");
    const health = await import("../api/cron/health-check.js");
    const { importOrgData, parseOrgWorkbook, readXlsx } = await import("../lib/orgsheet.js");
    const admin = await import("../api/admin.js");

    const send = async (events, secret = SECRET) => {
      const body = JSON.stringify({ destination: "Uffffffffffffffffffffffffffffffff", events });
      const sig = createHmac("sha256", secret).update(body).digest("base64");
      return POST(new Request("http://localhost/api/webhook", { method: "POST", body,
        headers: { "content-type": "application/json", "x-line-signature": sig } }));
    };
    const step = async (name, events, expectText) => {
      const before = calls.length;
      const res = await send(events);
      const line = calls.slice(before).filter(c => /\/message\/(reply|push)$/.test(c.url));
      const all = JSON.stringify(line.map(c => c.json));
      check(`${name}：HTTP 200`, res.status === 200, res.status);
      check(`${name}：送出 LINE 回覆／推播`, line.length > 0);
      if (expectText) check(`${name}：內容含「${expectText}」`, all.includes(expectText), all);
      return line;
    };
    const one = async q => (await q)[0];
    const kv = async key => (await one(sql`select value from ${T.kv} where key = ${key}`))?.value;

    const testStart = new Date();
    let before;
    console.log("\n── webhook 基本 ──");
    const bad = await send([follow(FAMILY)], "wrong-secret");
    check("簽章錯誤 → 401", bad.status === 401, bad.status);
    const noSig = await POST(new Request("http://localhost/api/webhook", { method: "POST", body: "{}" }));
    check("沒有簽章 → 401", noSig.status === 401, noSig.status);
    check("GET → 200", (await GET()).status === 200);
    const verify = await send([]);
    check("LINE 後台 Verify（空 events）→ 200", verify.status === 200);

    console.log("\n── 家屬：加好友與 onboarding ──");
    await step("follow", [follow(FAMILY)], "你現在在照顧誰");
    check("user_profiles 新增一列（onboarding 未完成）",
      (await one(sql`select onboarding_done from ${T.user_profiles} where user_id = ${FAMILY}`))?.onboarding_done === false);
    await step("Q1", [postback(FAMILY, "onboard=q1&val=" + encodeURIComponent("照顧媽媽"))], "目前大約是哪個階段");
    check("kv 有 onboarding 暫存", (await kv("onboard_" + FAMILY))?.includes("媽媽"));
    await step("Q2", [postback(FAMILY, "onboard=q2&val=" + encodeURIComponent("中度（需要協助日常生活）"))], "居住狀況");
    await step("Q3", [postback(FAMILY, "onboard=q3&val=" + encodeURIComponent("同住"))], "幾歲");
    await step("Q4a", [postback(FAMILY, "onboard=q4a&val=" + encodeURIComponent("75–85歲"))], "慢性病");
    await step("Q4b 選糖尿病", [postback(FAMILY, "onboard=q4b&val=" + encodeURIComponent("糖尿病"))], "已選：糖尿病");
    await step("Q4b 完成", [postback(FAMILY, "onboard=q4b&val=__done__")], "我已經記下來了");
    const prof = await one(sql`select * from ${T.user_profiles} where user_id = ${FAMILY}`);
    check("profile 已完成 onboarding（媽媽／子女／糖尿病）",
      prof.onboarding_done === true && prof.patient_title === "媽媽" && prof.relationship === "子女" &&
      prof.chronic_diseases === "糖尿病" && prof.age_range === "75–85歲", prof);
    check("onboarding 暫存已清除", (await kv("onboard_" + FAMILY)) === undefined);

    console.log("\n── 家屬：問答 ──");
    const qa = await step("家屬提問", [text(FAMILY, "媽媽半夜不睡覺一直走來走去怎麼辦")], "白天多帶她曬太陽");
    check("推播「這個建議有幫到你嗎？」", JSON.stringify(qa).includes("這個建議有幫到你嗎"));
    const conv = await one(sql`select * from ${T.conversations} where user_id = ${FAMILY} order by id desc limit 1`);
    check("conversations 寫入（advice、暱稱、成本）",
      conv?.response_mode === "advice" && conv.user_name === "測試暱稱" && conv.input_tokens === 1200 &&
      Number(conv.cost_usd) > 0, conv);
    check("kv session 有對話歷史", JSON.parse(await kv("session_" + FAMILY) || "{}").history?.length === 1);
    check("跨對話記憶摘要已寫入",
      (await one(sql`select conversation_summary from ${T.user_profiles} where user_id = ${FAMILY}`))
        ?.conversation_summary?.includes("夜間不睡"));
    check("kv advice_count = 1", (await kv("advice_count_" + FAMILY)) === "1");
    check("display_name 已回填",
      (await one(sql`select display_name from ${T.user_profiles} where user_id = ${FAMILY}`))?.display_name === "測試暱稱");

    // 語意搜尋（第二層）：放一個 embedding 與假 API 相同的測試 chunk，訊息不含任何關鍵字
    await sql`insert into ${T.knowledge_base} (chunk_id, full_reference, tags, text, embedding)
              values ('smoke_chunk', 'Smoke 測試段落', 'zzz-smoke', 'zzz', ${STUB_EMBEDDING})`;
    before = calls.length;
    await step("家屬提問（語意搜尋）", [text(FAMILY, "請問明天天氣如何呢我想出門走走看看")], "白天多帶她曬太陽");
    check("呼叫 Gemini embedContent", calls.slice(before).some(c => c.url.includes("gemini-embedding-001:embedContent")));
    check("conversations.chunks_used = smoke_chunk（float8[] 讀回、cosine = 1）",
      (await one(sql`select chunks_used from ${T.conversations} where user_id = ${FAMILY} order by id desc limit 1`))
        ?.chunks_used === "smoke_chunk");

    console.log("\n── 回饋 ──");
    await step("回饋 👍", [postback(FAMILY, "feedback=1&preview=" + encodeURIComponent("媽媽半夜"))]);
    await step("回饋 👎 → 追問哪裡要加強", [postback(FAMILY, "feedback=-1&preview=x")], "還需要加強");
    await step("改進面向", [postback(FAMILY, "improve=" + encodeURIComponent("實用度") + "&preview=x")], "更實用");
    const fb = await sql`select rating, feedback_type from ${T.feedback} where user_id = ${FAMILY} order by id`;
    check("feedback 寫入 3 筆（1 / -1 / 實用度）",
      fb.map(r => r.rating).join("|") === "1|-1|實用度", fb);

    console.log("\n── 照服員：開通與角色切換 ──");
    await step("未開通者按「我是照服員」", [postback(FAMILY, "role=careworker")], "需由研究團隊開通");
    await sql`insert into ${T.patients} (patient_code, patient_name, careworker_user_ids, services, created_at, source)
              values ('T001', '測試奶奶', ${CW}, 'BA07 沐浴及洗頭、BA20 陪伴服務', now(), '測試')`;
    await sql`insert into ${T.kv} (key, value) values ('RICHMENU_CW_ID', '"richmenu-smoke"'::jsonb)`;
    before = calls.length;
    await step("切換為照服員", [postback(CW, "role=careworker")], "已切換為【照服員模式】");
    check("呼叫 LINE 套用照服員選單",
      calls.slice(before).some(c => c.url.endsWith(`/user/${CW}/richmenu/richmenu-smoke`) && c.method === "POST"));
    const cwProf = await one(sql`select role, onboarding_done from ${T.user_profiles} where user_id = ${CW}`);
    check("user_profiles.role = careworker", cwProf?.role === "careworker" && cwProf.onboarding_done === true, cwProf);

    console.log("\n── 照服員：服務回報 ──");
    await step("輸入「回報」", [text(CW, "回報")], "請輸入今天為 測試奶奶");
    check("kv pending_report = T001", (await kv("pending_report_" + CW)) === "T001");
    const rep = await step("送出回報內容", [text(CW, "今天幫阿嬤洗澡洗頭，午餐吃半碗，右腳踝有點腫")], "服務紀錄");
    const reportId = (JSON.stringify(rep).match(/vr=ok&id=(R\d+)/) || [])[1];
    check("回覆附「正確／補充修改」按鈕", !!reportId, rep);
    const vl = await one(sql`select * from ${T.visit_logs} where report_id = ${reportId ?? ""}`);
    check("visit_logs 寫入（待確認）", vl?.confirm_status === "待確認" && vl.patient_code === "T001" &&
      vl.careworker_name === "測試暱稱" && JSON.parse(vl.structured_json).physical === "右腳踝有點腫", vl);
    await step("按「補充修改」", [postback(CW, "vr=edit&id=" + reportId)], "請直接輸入要補充");
    check("kv pending_amend", (await kv("pending_amend_" + CW)) === reportId);
    await step("送出補充", [text(CW, "排泄：今天有解便一次")], "已更新");
    const vl2 = await one(sql`select * from ${T.visit_logs} where report_id = ${reportId ?? ""}`);
    check("visit_logs 已合併補充內容（同一筆）",
      vl2?.id === vl?.id && vl2.observation.includes("［補充更正］排泄") && vl2.structured_text.includes("有解便一次"), vl2);
    await step("按「正確」", [postback(CW, "vr=ok&id=" + reportId)], "已確認並存檔");
    const vl3 = await one(sql`select confirm_status, confirmed_at from ${T.visit_logs} where report_id = ${reportId ?? ""}`);
    check("visit_logs 已確認", vl3?.confirm_status === "已確認" && vl3.confirmed_at instanceof Date, vl3);
    check("conversations 有 report 紀錄（含個案名稱）",
      (await sql`select 1 from ${T.conversations} where user_id = ${CW} and response_mode = 'report' and scope_name = '測試奶奶'`).length === 2);

    console.log("\n── 照服員：出發前摘要、一般問題 ──");
    await step("輸入「個案」→ 出發前摘要", [text(CW, "個案")], "上次服務回報");
    await step("輸入「一般問題」", [text(CW, "一般問題")], "好，請直接說你的問題");
    await step("一般問題提問", [text(CW, "失智長輩洗澡抗拒怎麼辦")], "對象：一般問題");
    const gq = await one(sql`select * from ${T.general_questions} where careworker_id = ${CW}`);
    check("general_questions 寫入", gq?.question === "失智長輩洗澡抗拒怎麼辦" && gq.bot_reply.includes("曬太陽"), gq);
    const scopes = await sql`select response_mode, question_scope, scope_source from ${T.conversations}
                             where user_id = ${CW} and response_mode in ('scope', 'advice', 'briefing') order by id`;
    check("conversations：briefing → scope → advice（general／按鈕選擇）",
      scopes.map(r => `${r.response_mode}:${r.question_scope}`).join(",") === "briefing:T001,scope:general,advice:general" &&
      scopes[2].scope_source === "按鈕選擇", scopes);

    console.log("\n── 照服員：沒指定對象的提問 → 先問個案 ──");
    await step("/重新開始", [text(CW, "/重新開始")], "我們重新開始");
    check("session 已清除", (await kv("session_" + CW)) === undefined);
    await step("提問（沒提到個案）", [text(CW, "最近晚上一直不睡怎麼辦")], "這個問題是關於哪位個案");
    check("kv pending_scope 存了原問題", (await kv("pending_scope_" + CW)) === "最近晚上一直不睡怎麼辦");
    await step("選個案 → 直接回答原問題", [postback(CW, "scope=T001")], "對象：測試奶奶");
    const sc = await one(sql`select user_message, question_scope, scope_source from ${T.conversations}
                             where user_id = ${CW} order by id desc limit 1`);
    check("conversations：原問題、T001、按鈕選擇",
      sc?.user_message === "最近晚上一直不睡怎麼辦" && sc.question_scope === "T001" && sc.scope_source === "按鈕選擇", sc);

    console.log("\n── 問卷 ──");
    await step("問卷開始", [postback(FAMILY, "survey=start")], "（1/3）");
    await step("問卷第 1 題", [postback(FAMILY, "survey=q0&score=4")], "（2/3）");
    check("feedback 寫入 naturalness = 4",
      (await one(sql`select rating from ${T.feedback} where user_id = ${FAMILY} and feedback_type = 'naturalness'`))?.rating === "4");

    console.log("\n── 群組報到 ──");
    await step("加入群組", [{ type: "join", ...base({ type: "group", groupId: GROUP }) }], "請在這個群組輸入「報到」");
    before = calls.length;
    const gr = await send([{ type: "message", message: { type: "text", id: "g1", text: "大家早" },
      ...base({ type: "group", groupId: GROUP, userId: MEMBER }) }]);
    check("群組一般訊息：HTTP 200 且不回覆", gr.status === 200 && !calls.slice(before).some(c => c.url.includes("/message/")));
    await step("群組「報到」", [{ type: "message", message: { type: "text", id: "g2", text: "報到" },
      ...base({ type: "group", groupId: GROUP, userId: MEMBER }) }], "已報到：小美");
    const ci = await one(sql`select * from ${T.group_checkins} where user_id = ${MEMBER}`);
    check("group_checkins 寫入（群組、暱稱）", ci?.group_id === GROUP && ci.display_name === "小美", ci);

    const grp = await one(sql`select * from ${T.line_groups} where group_id = ${GROUP}`);
    check("加入群組 → line_groups 記錄群組名稱", grp?.group_name === "朵朵督導群" && grp.joined_at && !grp.left_at, grp);

    console.log("\n── 機構資料匯入（importOrgData，用群組暱稱補 UID）──");
    const t = (h, m) => new Date(Date.UTC(1899, 11, 30, h, m));
    before = calls.length;
    await importOrgData({
      "服務員": [["姓名", "LINE UID", "Line 名稱", "備註"], ["說明"], ["範例：王大明"], ["王小美", "", "小美", ""]],
      "個案": [["個案姓名＊", "生日", "失智程度", "居住狀況", "負責服務員 1", "BA07 沐浴及洗頭"], ["說明"], ["範例：某某"],
              ["李阿公", new Date(Date.UTC(1940, 4, 1)), "中度", "獨居", "王小美", "v"]],
      "服務時段": [["個案姓名", "星期", "開始", "結束", "BA07 沐浴及洗頭"], ["說明"], ["範例"],
                ["李阿公", "週一", t(9, 0), t(11, 0), "v"]]
    }, { name: "朵朵", prefix: "DD", groupId: GROUP });
    const dd = await one(sql`select * from ${T.patients} where patient_name = '李阿公' and source = '朵朵'`);
    check("patients 新增朵朵個案（UID 由群組報到對應）",
      dd?.careworker_user_ids === MEMBER && dd.birth_ym === "1940-05" && dd.schedule === "週一 09:00–11:00（BA07）" &&
      /^DD\d+$/.test(dd.patient_code), dd);
    const pushedTo = calls.slice(before).filter(c => c.url.endsWith("/message/push")).map(c => c.json.to);
    check("推播開通通知給新照服員", pushedTo.includes(MEMBER) && pushedTo.includes(CW), pushedTo);
    check("kv NOTIFIED_CAREWORKERS", JSON.parse(await kv("NOTIFIED_CAREWORKERS") || "[]").includes(MEMBER));

    console.log("\n── 機構試算表範本（Google 匯出的 xlsx）──");
    const { readFileSync } = await import("node:fs");
    const tpl = parseOrgWorkbook(readXlsx(readFileSync(path.join(ROOT, "templates/org-sheet-template.xlsx"))), {});
    check("範本：所有欄位都對應得到、範例列不匯入", tpl.warnings.length === 0 &&
      Object.keys(tpl.staff).length === 0 && tpl.cases.length === 0, tpl.warnings);

    console.log("\n── 多機構：管理後台 ──");
    const H = ["說明列"], EX = ["範例：某某（請勿修改此列）"];
    SHEETS[SHEET_OK] = makeXlsx({
      "填寫說明": [["居家服務｜服務員與個案資料"]],
      "服務員": [["服務員姓名＊", "LINE UID＊", "Line 名稱", "備註"], H, EX,
                ["陳小美", "", "小美", ""], ["林大同", "Ubad", "", ""]],
      "個案": [["個案姓名＊", "生日", "失智程度", "居住狀況", "其他病史", "家屬關係", "其他行為描述", "個案其他生活背景",
               "負責服務員 1", "負責服務員 2", "負責服務員 3", "BA07\n沐浴及洗頭", "新增的欄位"], H, EX,
              ["李阿公", "1938-02", "輕度", "獨居", "", "", "", "白天居服、晚上女兒照顧", "陳小美", "", "", "V", ""],
              ["王奶奶", "", "中度", "與子女同住", "", "", "", "", "林大同", "", "", "", ""]],
      "服務時段": [["個案姓名＊", "星期＊", "開始時間", "結束時間", "BA07\n沐浴及洗頭"], H, EX,
                ["李阿公", "週二", "09:00", "11:00", "V"]]
    });
    SHEETS[SHEET_BAD] = makeXlsx({ "服務員": [["名字", "LINE UID"]], "個案": [["個案姓名"]] });

    process.env.ADMIN_PASSWORD = "smoke-admin-password";
    const adminPost = (data, cookie, ct = "application/json") => admin.POST(new Request("http://localhost/api/admin", {
      method: "POST", body: JSON.stringify(data), headers: { "content-type": ct, ...(cookie ? { cookie } : {}) } }));
    const page = admin.GET();
    check("後台 GET → HTML 頁面", page.status === 200 && (await page.text()).includes("機構管理"));
    check("未登入 → 401", (await adminPost({ action: "list" })).status === 401);
    check("密碼錯誤 → 401", (await adminPost({ action: "login", password: "wrong" })).status === 401);
    const login = await adminPost({ action: "login", password: "smoke-admin-password" });
    const setCookie = login.headers.get("set-cookie") || "";
    const ck = setCookie.split(";")[0];
    check("登入 → HttpOnly、SameSite=Strict cookie", login.status === 200 && /HttpOnly/.test(setCookie) &&
      /SameSite=Strict/.test(setCookie) && ck.startsWith("isupport_admin="), setCookie);
    check("偽造 cookie → 401", (await adminPost({ action: "list" }, "isupport_admin=9999999999.forged")).status === 401);
    check("非 JSON 的 POST → 415", (await adminPost({ action: "list" }, ck, "text/plain")).status === 415);

    await step("加入第二個群組", [{ type: "join", ...base({ type: "group", groupId: GROUP2 }) }], "報到");
    const listed = await (await adminPost({ action: "list" }, ck)).json();
    check("list：兩個群組與名稱", listed.groups?.length === 2 &&
      listed.groups.some(g => g.group_id === GROUP2 && g.group_name === "長照站群組"), listed);

    const save = d => adminPost({ action: "save", groupId: GROUP2, orgName: "長照站",
      sheetLink: `https://docs.google.com/spreadsheets/d/${SHEET_OK}/edit?gid=0#gid=0`, prefix: "lc", notifyIds: CW, ...d }, ck);
    const err = async r => (await r.json()).error || "";
    check("save：前綴格式錯 → 400", (await save({ prefix: "1A" })).status === 400);
    check("save：通知 UID 格式錯 → 400", (await save({ notifyIds: "Uabc" })).status === 400);
    check("save：連結格式錯 → 400", (await save({ sheetLink: "https://example.com" })).status === 400);
    check("save：試算表沒有公開 → 400 並說明", (await err(await save({
      sheetLink: `https://docs.google.com/spreadsheets/d/${SHEET_PRIVATE}/edit` }))).includes("知道連結的任何人"));
    check("save：缺必要欄位 → 400 並指出欄名", (await err(await save({
      sheetLink: `https://docs.google.com/spreadsheets/d/${SHEET_BAD}/edit` }))).includes("服務員姓名"));
    const sv = await save({});
    const svBody = await sv.json();
    check("save 成功：回報服務員 2 位、個案 2 位、缺 UID、未使用的欄位", sv.status === 200 &&
      svBody.check.staff === 2 && svBody.check.cases === 2 && svBody.check.staffMissingUid.includes("林大同") &&
      svBody.check.warnings.some(w => w.includes("新增的欄位")), svBody);
    const g2 = await one(sql`select * from ${T.line_groups} where group_id = ${GROUP2}`);
    check("line_groups 存入設定（前綴轉大寫）", g2.sheet_id === SHEET_OK && g2.code_prefix === "LC" &&
      g2.org_name === "長照站" && g2.notify_user_ids === CW, g2);
    check("save：前綴與其他群組重複 → 400", (await adminPost({ action: "save", groupId: GROUP, orgName: "朵朵",
      sheetLink: SHEET_OK, prefix: "LC" }, ck)).status === 400);
    check("save 不寫入個案", (await sql`select 1 from ${T.patients} where patient_code like 'LC%'`).length === 0);

    console.log("\n── 多機構：群組報到 → 自動同步該群組的試算表 ──");
    before = calls.length;
    await step("第二群組「報到」", [{ type: "message", message: { type: "text", id: "g3", text: "報到" },
      ...base({ type: "group", groupId: GROUP2, userId: MEMBER3 }) }], "已報到：小美");
    const lc = await sql`select * from ${T.patients} where patient_code like 'LC%' order by patient_code`;
    check("新增 LC01、LC02，來源＝機構名稱", lc.map(r => r.patient_code + r.patient_name + r.source).join("|") ===
      "LC01李阿公長照站|LC02王奶奶長照站", lc);
    check("只用本群組的報到暱稱補 UID（另一群組也有人叫「小美」）", lc[0]?.careworker_user_ids === MEMBER3, lc[0]);
    check("「個案其他生活背景」寫入 care_arrangement；服務與時段", lc[0]?.care_arrangement === "白天居服、晚上女兒照顧" &&
      lc[0].birth_ym === "1938-02" && lc[0].services === "BA07 沐浴及洗頭" && lc[0].schedule === "週二 09:00–11:00（BA07）", lc[0]);
    const dd2 = await one(sql`select * from ${T.patients} where patient_code like 'DD%' and patient_name = '李阿公'`);
    check("同名個案分屬不同機構，互不影響", dd2?.careworker_user_ids === MEMBER, dd2);
    const pushes = calls.slice(before).filter(c => c.url.endsWith("/message/push"));
    check("推播開通通知給新照服員", pushes.some(c => c.json.to === MEMBER3 && JSON.stringify(c.json).includes("開通完成")));
    check("有注意事項 → 推播給群組的通知對象", pushes.some(c => c.json.to === CW &&
      JSON.stringify(c.json).includes("新增的欄位")), pushes.map(c => c.json));
    const g2b = await one(sql`select * from ${T.line_groups} where group_id = ${GROUP2}`);
    check("line_groups 記錄同步時間與結果", g2b.last_sync_at && g2b.last_sync_result.includes("新增個案：2"), g2b);

    const sy = await (await adminPost({ action: "sync", groupId: GROUP2 }, ck)).json();
    check("後台「立即同步」→ 更新 2、新增 0", sy.ok && sy.added === 0 && sy.updated === 2, sy);
    check("已有個案後修改前綴 → 400", (await save({ prefix: "LD" })).status === 400);
    check("沒設定試算表的群組「立即同步」→ 400", (await adminPost({ action: "sync", groupId: GROUP }, ck)).status === 400);
    before = calls.length;
    await step("沒設定試算表的群組「報到」→ 照常記錄", [{ type: "message", message: { type: "text", id: "g4", text: "報到" },
      ...base({ type: "group", groupId: GROUP, userId: MEMBER }) }], "已報到");
    check("沒設定試算表 → 不下載試算表", !calls.slice(before).some(c => c.url.includes("docs.google.com")));

    await send([{ type: "leave", ...base({ type: "group", groupId: GROUP2 }) }]);
    const g2c = await one(sql`select * from ${T.line_groups} where group_id = ${GROUP2}`);
    check("被移出群組 → 標記 left_at，保留設定", g2c.left_at && g2c.code_prefix === "LC", g2c);
    check("登出 → 清除 cookie", /Max-Age=0/.test((await adminPost({ action: "logout" }, ck)).headers.get("set-cookie") || ""));

    console.log("\n── cron ──");
    const cronReq = (p, auth) => new Request("http://localhost" + p, { headers: auth ? { authorization: auth } : {} });
    check("cron 沒有 CRON_SECRET → 401", (await dailyStats.GET(cronReq("/api/cron/daily-stats"))).status === 401);
    // 台北時間「昨天」中午放一筆對話，檢查 writeDailyStats 以台北日期統計
    const { formatDate } = await import("../lib/config.js");
    const yday = formatDate(new Date(Date.now() - 86400000), "Asia/Taipei", "yyyy-MM-dd");
    await sql`delete from ${T.stats} where date = ${yday}`;
    await sql`insert into ${T.conversations} ("timestamp", user_id, response_time_ms, input_tokens, output_tokens, cost_usd, cost_twd, chunks_used)
              values (${new Date(yday + "T12:00:00+08:00")}, 'Usmoke', 100, 10, 5, 0.001, 0.032, 'isupport_m5_l5')`;
    const ds = await dailyStats.GET(cronReq("/api/cron/daily-stats", "Bearer smoke-cron"));
    const st = await one(sql`select * from ${T.stats} where date = ${yday}`);
    check("daily-stats cron → 200，寫入台北昨天的統計", ds.status === 200 && st?.total_messages >= 1, st);
    const hc = await health.GET(cronReq("/api/cron/health-check", "Bearer smoke-cron"));
    const hcBody = await hc.json();
    check("health-check cron → 200", hc.status === 200 && hcBody.version === "v5.10", hcBody);

    console.log("\n── 整體 ──");
    check("kv 有 session／profile／dispname／advice_count 等鍵",
      (await sql`select key from ${T.kv}`).length >= 6);
    const errs = await sql`select level, function, message from ${T.error_log}
                           where "timestamp" >= ${testStart} and (level like '%ERROR%' or level like '%CRITICAL%')`;
    check("error_log 沒有 ERROR／CRITICAL（safeExecute 沒有吞掉錯誤）", errs.length === 0, errs);
  } finally {
    if (sql) await sql.end({ timeout: 5 });
    cleanup();
  }
}

try {
  await main();
} catch (e) {
  console.error(e);
  results.push({ name: "未預期的例外：" + e.message, ok: false });
}
const failed = results.filter(r => !r.ok);
console.log(`\n${failed.length ? "FAIL" : "PASS"}：${results.length - failed.length}/${results.length} 項通過`);
failed.forEach(r => console.log("  ✗ " + r.name));
process.exit(failed.length ? 1 : 0);
