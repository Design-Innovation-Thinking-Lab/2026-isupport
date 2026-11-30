// ═══════════════════════════════════════════════════════════════
// 照服員功能（GAS §9 個案資料、§10 群組報到、§11 開通通知、§12 照服員指令、
//            §13 提問對象、§14 服務回報、§15 出發前摘要）
// 朵朵資料匯入（parseDuoduoWorkbook、importDuoduoData…）→ scripts/import-duoduo.js
// seedTestPatients → scripts/tools.js
// ═══════════════════════════════════════════════════════════════

import { ERROR_LEVELS, HEADERS, PCOL, VCOL, formatDate } from "./config.js";
import { sql, T, values, kvGet, kvPut, kvRemove } from "./db.js";
import { logError, safeExecute } from "./log.js";
import { _lineApi, _qrPostback, getLineDisplayName, linkCareworkerRichMenu, pushMessage,
         replyMessages, replySimple } from "./line.js";
import { callAI, callAISimple } from "./ai.js";
import { getUserProfile, saveUserRole, saveUserSession } from "./profiles.js";
import { logConversation, runQA } from "./bot.js";

// ═══════════════════════════════════════════════════════════════
// 9. 個案資料（Patients）
//    v5.10：欄位擴充（G 欄起），讀取改用 PCOL 欄位索引
// ═══════════════════════════════════════════════════════════════

/** 讀取 Patients 表，回傳全部個案 */
export async function _getAllPatients() {
  // MIGRATION: 試算表列順序 → order by created_at, patient_code（新增個案時 created_at 為當下時間；
  // 同一批匯入的朵朵個案 created_at 相同，再依代碼 DD01、DD02… 排序）。
  // 影響個案選單的排列順序與 patients[0]。
  const rows = await values(sql`
    select ${sql(HEADERS.PATIENTS)} from ${T.patients}
    order by created_at asc nulls last, patient_code asc`);
  return rows
    .map((r, i) => ({ r, row: i + 2 }))
    .filter(x => x.r[PCOL.patient_code])
    .map(x => _rowToPatient(x.r, x.row));
}

export function _rowToPatient(r, rowNumber) {
  const s = k => String(r[PCOL[k]] == null ? "" : r[PCOL[k]]).trim();
  return {
    row:          rowNumber,   // MIGRATION: 僅為相容保留（沒有程式使用）；更新個案請用 code（主鍵）
    code:         s("patient_code"),
    name:         s("patient_name"),
    familyIds:    s("family_user_ids").split(",").map(x => x.trim()).filter(Boolean),
    careworkers:  s("careworker_user_ids").split(",").map(x => x.trim()).filter(Boolean),
    note:         s("note"),
    alias:        s("alias"),
    source:       s("source"),
    birthYm:      s("birth_ym"),
    stage:        s("dementia_stage"),
    living:       s("living_situation"),
    history:      s("medical_history"),
    family:       s("family_relation"),
    behavior:     s("behavior"),
    arrangement:  s("care_arrangement"),
    services:     s("services").split("、").map(x => x.trim()).filter(Boolean),
    schedule:     s("schedule"),
    careworkerNames: s("careworker_names")
  };
}

/** 這位照服員被指派的個案 */
export async function getPatientsForCareworker(careworkerId) {
  return (await _getAllPatients()).filter(p => p.careworkers.indexOf(careworkerId) >= 0);
}

export async function _isAuthorizedCareworker(userId) {
  return (await _getAllPatients()).some(p => p.careworkers.indexOf(userId) >= 0);
}

/** 生日 YYYY-MM → 約略年齡 */
export function _ageFromBirthYm(ym) {
  const m = String(ym || "").match(/^(\d{4})-(\d{1,2})/);
  if (!m) return "";
  // MIGRATION: GAS 以專案時區（台北）取年月；Vercel 為 UTC，改用台北時間計算
  const now = new Date();
  let age = parseInt(formatDate(now, "Asia/Taipei", "yyyy"), 10) - parseInt(m[1], 10);
  if (parseInt(formatDate(now, "Asia/Taipei", "MM"), 10) < parseInt(m[2], 10)) age--;
  return age > 0 && age < 120 ? String(age) : "";
}

/** v5.10：個案基礎資料 → 給 AI 讀的文字區塊 */
export function formatPatientProfile(p) {
  const lines = [];
  lines.push("稱呼：" + p.name);
  if (p.birthYm) {
    const age = _ageFromBirthYm(p.birthYm);
    lines.push("出生年月：" + p.birthYm + (age ? "（約 " + age + " 歲）" : ""));
  }
  if (p.stage)       lines.push("失智程度：" + p.stage);
  if (p.living)      lines.push("居住狀況：" + p.living);
  if (p.history)     lines.push("其他病史：" + p.history);
  if (p.family)      lines.push("家屬關係：" + p.family);
  if (p.arrangement) lines.push("目前照顧方式：" + p.arrangement);
  if (p.behavior)    lines.push("行為描述：" + p.behavior);
  if (p.services.length) lines.push("服務項目：" + p.services.join("、"));
  if (p.schedule)    lines.push("服務時段：" + p.schedule);
  if (p.note)        lines.push("管理者備註：" + p.note);
  return lines.join("\n");
}

// ═══════════════════════════════════════════════════════════════
// 10. v5.10 群組報到（朵朵資料匯入本身 → scripts/import-duoduo.js）
// ═══════════════════════════════════════════════════════════════

export const LINE_UID_RE = /^U[0-9a-f]{32}$/;

export function _pad2(n) { return (n < 10 ? "0" : "") + n; }

/** 群組內輸入「報到」：記下 UID 與群組暱稱（不記錄其他訊息內容） */
export async function handleGroupCheckin(event) {
  const src = event.source;
  const groupId = src.groupId || src.roomId || "";
  const userId  = src.userId || "";
  if (!userId) {
    await replySimple(event.replyToken, "抱歉，讀不到你的 LINE 帳號資訊，請改成私訊小幫手輸入「/我的ID」。");
    return;
  }
  let name = "";
  try {
    const path = src.groupId ? "group/" + src.groupId : "room/" + src.roomId;
    const res = await _lineApi("get", "https://api.line.me/v2/bot/" + path + "/member/" + userId);
    if (res.code === 200) name = JSON.parse(res.body).displayName || "";
  } catch (e) {}

  await safeExecute("handleGroupCheckin", async () => {
    await sql`
      insert into ${T.group_checkins} ("timestamp", group_id, user_id, display_name)
      values (${new Date()}, ${groupId}, ${userId}, ${name})`;
  });
  await replySimple(event.replyToken, "✅ 已報到：" + (name || "（暱稱讀取失敗）") +
    "\n如果你在研究名單上，稍後會收到小幫手私訊的開通通知。");

  // v5.10d：報到後自動匯入朵朵資料 → 名單上的人立即開通並收到通知
  // MIGRATION: TODO 自動匯入已停用。原本在這裡取 LockService 鎖後呼叫 importDuoduoData()，
  //   它會用 SpreadsheetApp.openById(DUODUO_SHEET_ID) 即時讀取朵朵試算表，再用「服務員」分頁的
  //   「Line 名稱」比對剛報到的群組暱稱來補上 UID。Patients 表只存服務員姓名（careworker_names），
  //   沒有「Line 名稱」也沒有其他朵朵欄位，無法只靠資料庫重做這個比對；移植規範不使用 Google API 憑證。
  //   目前作法：報到照常記錄；研究團隊收到報到後，執行 scripts/import-duoduo.js（匯入時會用
  //   GroupCheckins 比對 UID，並推播開通通知）。可選方案見 MIGRATION.md〈朵朵自動匯入〉。
}

// ═══════════════════════════════════════════════════════════════
// 11. 開通通知（v5.1c；v5.10 抽成共用函式，匯入後也會呼叫）
// MIGRATION: onPatientsEdited（試算表 onEdit 觸發器）不存在了；改由
//   scripts/import-duoduo.js 匯入後、scripts/notify-authorized-careworkers.js、
//   以及每日 cron（api/cron/health-check.js）呼叫本函式。
// ═══════════════════════════════════════════════════════════════

/** 對「新出現」的照服員 ID 推播開通完成，回傳推播人數 */
export async function notifyNewlyAuthorizedCareworkers() {
  // MIGRATION: NOTIFIED_CAREWORKERS 由指令碼屬性改存 kv（不過期）
  const notified = JSON.parse((await kvGet("NOTIFIED_CAREWORKERS")) || "[]");

  const allIds = {};
  (await _getAllPatients()).forEach(p => p.careworkers.forEach(id => { allIds[id] = true; }));

  const newIds = Object.keys(allIds).filter(id =>
    LINE_UID_RE.test(id) && notified.indexOf(id) < 0);
  if (!newIds.length) return 0;

  for (const id of newIds) {
    await pushMessage(id,
      "開通完成 🎉\n\n" +
      "你已可以使用【照服員模式】。\n" +
      "請點下方選單的「我是照服員」，選單會換成照服員專用的按鈕：\n" +
      "・出發前摘要　・服務回報\n" +
      "・個案提問　　・一般問題");
    notified.push(id);
  }
  await kvPut("NOTIFIED_CAREWORKERS", JSON.stringify(notified), null);
  await logError(ERROR_LEVELS.INFO, "notifyNewlyAuthorizedCareworkers", "📣 已推播開通通知", { ids: newIds.join(", ") });
  return newIds.length;
}

// ═══════════════════════════════════════════════════════════════
// 12. 照服員指令與狀態（v5.4 → v5.10）
//     快取狀態（MIGRATION: CacheService → kv，TTL 不變）：
//       pending_report_<uid>  = 個案代碼（等這位照服員輸入服務回報）
//       pending_amend_<uid>   = report_id（等補充修改內容）
//       pending_scope_<uid>   = 尚未決定對象的提問原文
// ═══════════════════════════════════════════════════════════════

export const CW_TEXT_COMMANDS = {
  BRIEF:   ["個案", "我的個案", "名單", "個案清單", "出發前摘要", "摘要"],
  GENERAL: ["一般問題", "一般"],
  ASKCASE: ["個案提問", "換個案"],
  HELP:    ["使用說明", "說明", "照服員說明"]
};

export function _isCwCommand(msg) {
  return Object.keys(CW_TEXT_COMMANDS).some(k => CW_TEXT_COMMANDS[k].indexOf(msg) >= 0) ||
         msg.indexOf("回報") === 0 || msg.indexOf("服務回報") === 0 || msg.indexOf("/") === 0;
}

export const CW_HELP_TEXT =
  "【照服員選單】\n" +
  "・出發前摘要：選個案，看近期狀況和上次服務回報\n" +
  "・服務回報：服務結束後記錄，小幫手整理好給你確認\n" +
  "・個案提問：問某位個案的照顧問題，會參考他的資料\n" +
  "・一般問題：一般照護知識，不針對特定個案\n" +
  "・切換為家屬：回到家屬模式\n\n" +
  "也可以直接打字，例如「回報」「個案」「一般問題」。\n" +
  "電腦版 LINE 看不到選單時，打字一樣可以用。";

/**
 * 照服員文字訊息前處理。回傳 true 表示已處理（不進一般問答流程）
 */
export async function handleCareworkerCommand(userId, replyToken, userMessage, startTime) {
  const msg   = userMessage.trim();
  const isCmd = _isCwCommand(msg);

  // ── 1. 補充修改中的服務回報 ──
  const amendId = await kvGet("pending_amend_" + userId);
  if (amendId && !isCmd) {
    await kvRemove("pending_amend_" + userId);
    await amendVisitReport(userId, replyToken, amendId, msg, startTime);
    return true;
  }

  // ── 2. 等待輸入的服務回報 ──
  const pendingCode = await kvGet("pending_report_" + userId);
  if (pendingCode && !isCmd) {
    await kvRemove("pending_report_" + userId);
    const patient = (await _getAllPatients()).find(p => p.code === pendingCode);
    if (patient && patient.careworkers.indexOf(userId) >= 0) {
      await createVisitReport(userId, replyToken, patient, msg, startTime);
      return true;
    }
  }

  // ── 3. 等待選對象的提問：照服員直接打個案名或「一般」──
  const pendingQ = await kvGet("pending_scope_" + userId);
  if (pendingQ && !isCmd) {
    const patients = await getPatientsForCareworker(userId);
    const hit = patients.find(p => p.name && msg.indexOf(p.name) >= 0 && msg.length <= p.name.length + 6);
    if (hit) { await resolveScope(userId, replyToken, hit.code, startTime); return true; }
    if (/^一般/.test(msg) || msg === "都不是" || msg === "沒有特定") {
      await resolveScope(userId, replyToken, "general", startTime); return true;
    }
    // 其他 → 視為新的提問，交給問答流程重新判斷
    await kvRemove("pending_scope_" + userId);
  }

  // ── 4. 文字指令 ──
  if (CW_TEXT_COMMANDS.HELP.indexOf(msg) >= 0) { await replySimple(replyToken, CW_HELP_TEXT); return true; }
  if (CW_TEXT_COMMANDS.BRIEF.indexOf(msg) >= 0) { await handleCareworkerMenu(userId, replyToken, "brief", startTime); return true; }
  if (CW_TEXT_COMMANDS.GENERAL.indexOf(msg) >= 0) { await handleCareworkerMenu(userId, replyToken, "general", startTime); return true; }
  if (CW_TEXT_COMMANDS.ASKCASE.indexOf(msg) >= 0) { await handleCareworkerMenu(userId, replyToken, "askcase", startTime); return true; }

  // 「回報」「服務回報」「回報 王奶奶 今天精神不錯」
  if (msg.indexOf("回報") === 0 || msg.indexOf("服務回報") === 0) {
    const patients = await getPatientsForCareworker(userId);
    if (!patients.length) { await replySimple(replyToken, "目前還沒有指派給你的個案，無法回報。"); return true; }
    const rest = msg.replace(/^(服務)?回報/, "").replace(/^[\s:：，,]+/, "");
    const hit = patients.find(p => p.name && rest.indexOf(p.name) === 0);
    if (hit) {
      const obs = rest.substring(hit.name.length).replace(/^[\s:：，,]+/, "");
      if (obs) { await createVisitReport(userId, replyToken, hit, obs, startTime); return true; }
      await startVisitReport(userId, replyToken, hit);
      return true;
    }
    await handleCareworkerMenu(userId, replyToken, "report", startTime);
    return true;
  }

  // ── 5. 個案名稱 + 狀況類關鍵字 → 出發前摘要 ──
  const statusKeywords = /狀況|最近|摘要|交班|準備|怎麼樣|去看|訪視/;
  if (statusKeywords.test(msg) && msg.length <= 20) {
    const hit = (await getPatientsForCareworker(userId)).find(p => p.name && msg.indexOf(p.name) >= 0);
    if (hit) { await handleBriefingRequest(userId, replyToken, hit.code); return true; }
  }

  return false;
}

/** 列出個案讓照服員選（Quick Reply） */
export async function _replyPatientPicker(replyToken, patients, text, dataKey, displayPrefix, extraItems) {
  const items = patients.slice(0, 12).map(p =>
    _qrPostback(p.name, dataKey + "=" + encodeURIComponent(p.code), (displayPrefix || "") + p.name));
  (extraItems || []).forEach(x => items.push(x));
  await replyMessages(replyToken, [{ type: "text", text, quickReply: { items: items.slice(0, 13) } }]);
}

/**
 * v5.10：照服員選單按鈕（postback cw=xxx）與對應的文字指令
 */
export async function handleCareworkerMenu(userId, replyToken, action, startTime) {
  if (!(await _isAuthorizedCareworker(userId))) {
    await _replyNotAuthorized(userId, replyToken);
    return;
  }
  // 有開通但還在家屬模式 → 自動切成照服員
  const profile = await getUserProfile(userId);
  if (!profile || profile.role !== "careworker") {
    await saveUserRole(userId, "careworker");
    await linkCareworkerRichMenu(userId);
  }

  const patients = await getPatientsForCareworker(userId);

  if (action === "help") {
    await replySimple(replyToken, CW_HELP_TEXT);

  } else if (action === "brief") {
    if (patients.length === 1) { await handleBriefingRequest(userId, replyToken, patients[0].code); return; }
    await _replyPatientPicker(replyToken, patients, "要看哪位個案的出發前摘要？", "brief", "查看 ");

  } else if (action === "report") {
    if (patients.length === 1) { await startVisitReport(userId, replyToken, patients[0]); return; }
    await _replyPatientPicker(replyToken, patients, "要回報哪位個案的服務？", "report", "回報 ");

  } else if (action === "askcase") {
    await _replyPatientPicker(replyToken, patients, "要問哪位個案的照顧問題？", "scope", "問 ");

  } else if (action === "general") {
    await resolveScope(userId, replyToken, "general", startTime);
  }
}

export async function _replyNotAuthorized(userId, replyToken) {
  const dispName = await getLineDisplayName(userId);
  await replySimple(replyToken,
    "照服員模式需由研究團隊開通 🧑‍⚕️\n\n" +
    "請把這則訊息截圖或轉傳給研究團隊：\n" +
    "─────────\n" +
    "暱稱：" + (dispName || "（無法取得）") + "\n" +
    "ID：" + userId + "\n" +
    "─────────\n\n" +
    "開通完成後，再點一次「我是照服員」就可以使用。");
}

// ═══════════════════════════════════════════════════════════════
// 13. v5.10 提問對象（個案 / 一般問題）
// ═══════════════════════════════════════════════════════════════

/** 照服員開新話題、又沒指定對象 → 先問是哪位個案 */
export async function askScope(userId, replyToken, question, patients) {
  await kvPut("pending_scope_" + userId, question.substring(0, 1500), 900);
  await _replyPatientPicker(replyToken, patients,
    "這個問題是關於哪位個案？\n如果不是針對特定個案，請選「一般問題」。",
    "scope", "關於 ",
    [_qrPostback("一般問題", "scope=general", "一般問題")]);
}

/**
 * 決定對象後：存進 session；若有待回答的提問就直接回答
 * scope = 個案代碼 或 "general"
 */
export async function resolveScope(userId, replyToken, scope, startTime) {
  let label = "一般問題";
  if (scope !== "general") {
    const p = (await getPatientsForCareworker(userId)).find(x => x.code === scope);
    if (!p) { await replySimple(replyToken, "這個個案不在你的指派名單內。"); return; }
    label = p.name;
  }
  await saveUserSession(userId, { scope, scopeSource: SCOPE_SOURCE.BUTTON, topic: "", history: [] });

  // v5.10b：把「選擇對象」這個動作寫進對話紀錄
  await logConversation(userId,
    "[選擇對象] " + label + (scope === "general" ? "" : "（" + scope + "）"),
    "", "", "direct", "scope", 0, 0, 0, "", scope, label, SCOPE_SOURCE.BUTTON);

  const pendingQ = await kvGet("pending_scope_" + userId);
  await kvRemove("pending_scope_" + userId);
  if (pendingQ) {
    const profile = await getUserProfile(userId);
    await runQA(userId, replyToken, pendingQ, profile, startTime || Date.now());
    return;
  }

  await replySimple(replyToken, scope === "general"
    ? "好，請直接說你的問題。\n這次我會當作一般照護問題回答，不套用特定個案的資料。"
    : "好，接下來的問題我會參考「" + label + "」的資料回答。請說。");
}

/** v5.10b：對象的決定方式（寫進 Conversations Q 欄） */
export const SCOPE_SOURCE = {
  BUTTON:   "按鈕選擇",
  NAMED:    "訊息提到名字",
  INHERIT:  "沿用前一句",
  NO_CASES: "無指派個案，自動一般"
};

/**
 * 從 session 或訊息內容判斷這則提問的對象
 * 回傳 { code, source }；無法判斷回傳 null
 */
export function _detectScope(userId, userMessage, session, patients) {
  // 訊息裡直接提到負責個案的名字 → 以訊息為準
  const named = patients.find(p => p.name && userMessage.indexOf(p.name) >= 0);
  if (named) return { code: named.code, source: SCOPE_SOURCE.NAMED };
  if (session && session.scope) {
    const fresh = !(session.history && session.history.length) && session.scopeSource;
    return { code: session.scope, source: fresh ? session.scopeSource : SCOPE_SOURCE.INHERIT };
  }
  if (!patients.length) return { code: "general", source: SCOPE_SOURCE.NO_CASES };
  return null;
}

// ═══════════════════════════════════════════════════════════════
// 14. v5.10 服務回報（結構化整理＋確認）
// ═══════════════════════════════════════════════════════════════

export async function startVisitReport(userId, replyToken, patient) {
  await kvPut("pending_report_" + userId, patient.code, 1800);
  const svc = patient.services.length
    ? "\n\n這位個案的服務項目：\n" + patient.services.map(s => "・" + s).join("\n")
    : "";
  await replySimple(replyToken,
    "請輸入今天為 " + patient.name + " 服務的內容和觀察，一則訊息寫完就好。\n\n" +
    "可以包含：做了哪些服務、精神與情緒、飲食、睡眠、排泄、行為、身體狀況，有沒有異常。" +
    svc + "\n\n送出後我會整理成服務紀錄，讓你確認。");
}

/** AI 整理服務回報 → { obj, text, tokens } */
export async function structureVisitReport(patient, rawText) {
  const services = patient.services.length ? patient.services.join("、") : "（未提供）";
  const prompt =
`你是居家服務紀錄助理。照服員剛結束對個案「${patient.name}」的服務，以下是他的口語回報。
請整理成結構化的服務紀錄，讓照服員確認有沒有漏寫或被誤解。

【這位個案登記的服務項目】
${services}

【照服員的回報原文】
${rawText}

規則：
1. 只根據回報原文整理，不推測、不補寫、不加建議。
2. 原文沒提到的欄位填「未提及」。
3. services_done：對應到上面的服務項目名稱（例如「BA07 沐浴及洗頭」）；原文提到但不在清單內的服務也列出，後面加「（清單外）」。
4. abnormal：原文中的異常、風險、和平常不同的地方；沒有就填「無」。
5. follow_up：原文中需要追蹤、轉知家屬或通報的事；沒有就填「無」。
6. need_confirm：原文語意不清、可能被誤解、或前後矛盾的地方，用一句問句寫；沒有就留空字串。
7. 每個欄位用簡短的書面語，一欄不超過 50 字。

只輸出一個 JSON，第一個字元是 {：
{"services_done":["..."],"mood":"","eating":"","sleep":"","toileting":"","behavior":"","physical":"","abnormal":"","follow_up":"","need_confirm":""}`;

  const date = formatDate(new Date(), "Asia/Taipei", "MM/dd");
  let result = { text: "", inputTokens: 0, outputTokens: 0, model: "" };
  try {
    result = await callAISimple(prompt, 700, 0.2);
  } catch (e) {
    await logError(ERROR_LEVELS.ERROR, "structureVisitReport", e.message, { code: patient.code });
  }

  let obj = null;
  try {
    const m = String(result.text || "").replace(/^```json\s*/i, "").replace(/```$/, "").match(/\{[\s\S]*\}/);
    if (m) obj = JSON.parse(m[0]);
  } catch (e) {}

  let text;
  if (obj) {
    const v = x => (x && String(x).trim()) || "未提及";
    const svc = Array.isArray(obj.services_done) && obj.services_done.length
      ? obj.services_done.join("、") : "未提及";
    text =
      "📝 " + patient.name + "｜服務紀錄（" + date + "）\n\n" +
      "✅ 完成服務：" + svc + "\n\n" +
      "👀 個案狀況\n" +
      "・精神與情緒：" + v(obj.mood) + "\n" +
      "・飲食與飲水：" + v(obj.eating) + "\n" +
      "・睡眠：" + v(obj.sleep) + "\n" +
      "・排泄：" + v(obj.toileting) + "\n" +
      "・行為表現：" + v(obj.behavior) + "\n" +
      "・身體狀況：" + v(obj.physical) + "\n\n" +
      "⚠️ 異常／風險：" + ((obj.abnormal && String(obj.abnormal).trim()) || "無") + "\n" +
      "📌 需追蹤／通報：" + ((obj.follow_up && String(obj.follow_up).trim()) || "無") +
      (obj.need_confirm && String(obj.need_confirm).trim()
        ? "\n\n❓ 想跟你確認：" + String(obj.need_confirm).trim() : "");
  } else {
    text = "📝 " + patient.name + "｜服務紀錄（" + date + "）\n\n" +
      "（自動整理失敗，已保存你的原文）\n\n" + rawText.substring(0, 800);
  }
  return { obj, text, inputTokens: result.inputTokens, outputTokens: result.outputTokens, model: result.model };
}

export function _confirmButtons(reportId) {
  return [
    _qrPostback("✅ 正確", "vr=ok&id=" + reportId, "正確"),
    _qrPostback("✏️ 補充修改", "vr=edit&id=" + reportId, "補充修改")
  ];
}

export async function createVisitReport(userId, replyToken, patient, rawText, startTime) {
  const t0 = startTime || Date.now();
  const s  = await structureVisitReport(patient, rawText);
  const reportId = "R" + formatDate(new Date(), "Asia/Taipei", "yyMMddHHmmss") +
                   Math.floor(Math.random() * 90 + 10);

  await safeExecute("createVisitReport_save", async () => {
    await sql`
      insert into ${T.visit_logs} ("timestamp", patient_code, patient_name, careworker_id,
        careworker_name, observation, report_id, structured_text, structured_json,
        confirm_status, confirmed_at)
      values (${new Date()}, ${patient.code}, ${patient.name},
        ${userId}, ${await getLineDisplayName(userId)},
        ${rawText.substring(0, 2000)},
        ${reportId}, ${s.text}, ${s.obj ? JSON.stringify(s.obj) : ""},
        '待確認', null)`;
  });

  await replyMessages(replyToken, [{
    type: "text",
    text: s.text + "\n\n請確認有沒有漏寫或寫錯。",
    quickReply: { items: _confirmButtons(reportId) }
  }]);

  await logConversation(userId, "[服務回報] " + patient.name + "：" + rawText, s.text,
    "", "direct", "report", Date.now() - t0, s.inputTokens, s.outputTokens, s.model, patient.code);
}

// MIGRATION: 回傳 { row: visit_logs.id, values }，之後以 id（主鍵）更新同一筆，取代列號。
// 與 GAS 相同，同一 report_id 有多筆時取最早的一筆（order by id）。
export async function _findVisitRow(reportId) {
  const data = await values(sql`
    select id, ${sql(HEADERS.VISIT_LOGS)} from ${T.visit_logs}
    where report_id = ${reportId} order by id limit 1`);
  if (!data.length) return null;
  return { row: data[0][0], values: data[0].slice(1) };
}

/** postback vr=ok / vr=edit */
export async function handleReportConfirm(userId, replyToken, action, reportId) {
  const found = await _findVisitRow(reportId);
  if (!found || String(found.values[VCOL.careworker_id]) !== userId) {
    await replySimple(replyToken, "找不到這筆服務紀錄，請重新回報一次。");
    return;
  }
  const name = found.values[VCOL.patient_name];

  if (action === "ok") {
    await sql`
      update ${T.visit_logs} set confirm_status = '已確認', confirmed_at = ${new Date()}
      where id = ${found.row}`;
    await replySimple(replyToken, "已確認並存檔 ✅\n這份紀錄會放進 " + name + " 下次的出發前摘要。辛苦了！");
  } else {
    await kvPut("pending_amend_" + userId, reportId, 1800);
    await replySimple(replyToken,
      "請直接輸入要補充或更正的地方，例如：\n" +
      "「排泄：今天有解便一次」\n「沒有洗頭，只有擦澡」\n\n我會重新整理一次給你確認。");
  }
}

export async function amendVisitReport(userId, replyToken, reportId, amendText, startTime) {
  const found = await _findVisitRow(reportId);
  if (!found || String(found.values[VCOL.careworker_id]) !== userId) {
    await replySimple(replyToken, "找不到這筆服務紀錄，請重新回報一次。");
    return;
  }
  const patient = (await _getAllPatients()).find(p => p.code === String(found.values[VCOL.patient_code]));
  if (!patient) { await replySimple(replyToken, "找不到這位個案的資料。"); return; }

  const merged = String(found.values[VCOL.observation]) + "\n［補充更正］" + amendText;
  const s = await structureVisitReport(patient, merged +
    "\n（注意：［補充更正］的內容優先於前面的原文）");

  await sql`
    update ${T.visit_logs} set
      observation     = ${merged.substring(0, 2000)},
      structured_text = ${s.text},
      structured_json = ${s.obj ? JSON.stringify(s.obj) : ""},
      confirm_status  = '待確認'
    where id = ${found.row}`;

  await replyMessages(replyToken, [{
    type: "text",
    text: "已更新 ✏️\n\n" + s.text + "\n\n這樣正確嗎？",
    quickReply: { items: _confirmButtons(reportId) }
  }]);

  await logConversation(userId, "[服務回報補充] " + patient.name + "：" + amendText, s.text,
    "", "direct", "report", Date.now() - (startTime || Date.now()),
    s.inputTokens, s.outputTokens, s.model, patient.code);
}

/** 某個案近期的服務回報（新的在後） */
export async function _getRecentVisitReports(patientCode, days, max) {
  try {
    const cutoff = Date.now() - days * 86400000;
    // MIGRATION: 個案代碼與日期條件改在 SQL 篩選；列順序 = id 順序（寫入順序）
    return (await values(sql`
      select ${sql(HEADERS.VISIT_LOGS)} from ${T.visit_logs}
      where patient_code = ${patientCode} and "timestamp" >= ${new Date(cutoff)}
      order by id`))
      .slice(-max)
      .map(r => ({
        date:   formatDate(new Date(r[VCOL.timestamp]), "Asia/Taipei", "MM/dd"),
        who:    String(r[VCOL.careworker_name] || "照服員"),
        text:   String(r[VCOL.structured_text] || r[VCOL.observation] || ""),
        raw:    String(r[VCOL.observation] || ""),
        status: String(r[VCOL.confirm_status] || "")
      }));
  } catch (e) {
    return [];
  }
}

// ═══════════════════════════════════════════════════════════════
// 15. 出發前摘要（v5.4 → v5.10）
// ═══════════════════════════════════════════════════════════════

export async function handleBriefingRequest(careworkerId, replyToken, patientCode) {
  const patient = (await _getAllPatients()).find(p => p.code === patientCode);
  if (!patient) {
    await replySimple(replyToken, "找不到這個個案，請輸入「個案」重新選取。");
    return;
  }
  if (patient.careworkers.indexOf(careworkerId) < 0) {
    await replySimple(replyToken, "這個個案不在你的指派名單內，無法查看。");
    return;
  }

  const startTime = Date.now();
  const briefing  = await buildPatientBriefing(patient);

  // v5.10：另附上次服務回報（原樣，不經 AI 改寫）
  const messages = [{ type: "text", text: briefing.text }];
  const last = (await _getRecentVisitReports(patient.code, 90, 1))[0];
  if (last) {
    messages.push({ type: "text",
      text: "🗂 上次服務回報（" + last.date + "｜" + last.who +
            (last.status === "已確認" ? "" : "｜未確認") + "）\n\n" +
            last.text.replace(/^📝[^\n]*\n\n/, "").substring(0, 1500) });
  }
  await replyMessages(replyToken, messages);

  await logConversation(
    careworkerId, "[出發前摘要] " + patient.name, briefing.text,
    "", "direct", "briefing", Date.now() - startTime,
    briefing.inputTokens, briefing.outputTokens, briefing.model, patient.code
  );
}

/** 彙整個案資料 → AI 生成交班摘要 */
export async function buildPatientBriefing(patient) {
  // 1. 個案基礎資料（v5.10：朵朵匯入欄位優先；沒有就用家屬 profile）
  let profileText = formatPatientProfile(patient);
  let summaryText = "";
  for (const fid of patient.familyIds) {
    const p = await getUserProfile(fid);
    if (p && p.onboarding_done) {
      const chronic = Array.isArray(p.chronic_diseases) ? p.chronic_diseases.join("、") : "";
      profileText += `\n家屬填寫：稱謂 ${p.patient_title}｜病程 ${p.disease_stage}｜居住 ${p.living_situation}｜年齡 ${p.age_range}` +
                     (chronic ? `｜慢性病 ${chronic}` : "");
      if (p.conversation_summary) summaryText = p.conversation_summary;
      break;
    }
  }

  // 2. 近 14 天對話：家屬對話 ＋ 照服員針對此個案的提問（v5.10）
  // MIGRATION: 「只掃最近 800 列」→ 依 id 取最後 801 筆（GAS 的 startRow 算法實際含 801 列），
  //   其餘篩選邏輯不變。
  const recent = await values(sql`
    select ${sql(HEADERS.CONVERSATIONS.slice(0, 15))} from (
      select * from ${T.conversations} order by id desc limit 801
    ) last_rows order by id`);
  let convText  = "（近兩週沒有相關對話記錄）";
  if (recent.length > 0) {
    const cutoff = Date.now() - 14 * 86400000;
    const rows = recent
      .filter(r => {
        if (!r[0]) return false;
        const t = new Date(r[0]).getTime();
        if (isNaN(t) || t < cutoff) return false;
        const fromFamily = patient.familyIds.indexOf(String(r[1])) >= 0;
        const aboutCase  = String(r[14]) === patient.code &&
                           ["report", "briefing"].indexOf(String(r[7])) < 0;
        return fromFamily || aboutCase;
      })
      .slice(-30);
    if (rows.length) {
      convText = rows.map(r => {
        const d = formatDate(new Date(r[0]), "Asia/Taipei", "MM/dd");
        const who = patient.familyIds.indexOf(String(r[1])) >= 0 ? "家屬" : "照服員提問";
        return `${d} ${who}：${String(r[3]).substring(0, 60)}\n     小幫手：${_botTextFromLog(r[4]).substring(0, 80)}`;
      }).join("\n");
    }
  }

  // 3. 近 30 天服務回報（最多 10 筆）
  const reports = await _getRecentVisitReports(patient.code, 30, 10);
  const visitText = reports.length
    ? reports.map(v => `${v.date} ${v.who}${v.status === "已確認" ? "" : "（未確認）"}：` +
        v.text.replace(/^📝[^\n]*\n\n/, "").replace(/\n+/g, "；").substring(0, 300)).join("\n")
    : "（尚無服務回報記錄）";

  const prompt = `你是失智照護的個案管理助理。照服員即將前往服務個案「${patient.name}」，請根據以下資料整理一份出發前交班摘要。

【個案基本資料】
${profileText}

【跨對話記憶摘要】
${summaryText || "（無）"}

【照服員近期服務回報（第一手現場觀察，權重最高）】
${visitText}

【近兩週的相關對話】
${convText}

輸出要求：
- 純文字，不用 JSON、不用 markdown 符號，適合在 LINE 閱讀
- 總長 400 字以內，用以下結構（沒有資料的段落寫「無特別記錄」）：

📋 ${patient.name}｜出發前摘要
🩺 基本狀況：（一兩句）
📈 近期變化：（2-4 點，最重要的排前面，標日期；來源不同時註明「照服員回報」或「家屬回報」）
⚠️ 服務注意：（安全風險、BPSD、溝通要點）
📌 建議追蹤：（值得這次現場確認的事）`;

  try {
    const result = await callAI(prompt, [], "請產生交班摘要");
    return { text: result.text, inputTokens: result.inputTokens,
             outputTokens: result.outputTokens, model: result.model };
  } catch (e) {
    await logError(ERROR_LEVELS.ERROR, "buildPatientBriefing", e.message, { code: patient.code });
    return { text: "⚠️ 摘要產生失敗，請稍後再試。", inputTokens: 0, outputTokens: 0, model: "" };
  }
}

/** Conversations 的 bot_response（可能是 JSON）→ 純文字 */
export function _botTextFromLog(raw) {
  let bot = String(raw || "");
  try {
    const cleaned = bot.replace(/^```json\s*/i, "").replace(/```$/, "").trim();
    const m = cleaned.match(/\{[\s\S]*\}/);
    if (m) {
      const o = JSON.parse(m[0]);
      bot = o.clarify || o.reply ||
            [o.empathy, o.reason, (o.steps || []).join("；")].filter(Boolean).join(" ");
    }
  } catch (e) {}
  return bot;
}
