// ═══════════════════════════════════════════════════════════════
// GAS §5 UserProfiles 管理、§6 Onboarding、§8 Session、§16 角色切換與 LINE 暱稱
// MIGRATION: 「找 user_id 所在列 → getRange(row, col).setValues」改成以主鍵 user_id 更新
// ═══════════════════════════════════════════════════════════════

import { CHRONIC_DISEASES, ONBOARDING, PATIENT_TITLE_MAP, formatDate } from "./config.js";
import { sql, T, values, kvGet, kvPut, kvRemove } from "./db.js";
import { safeExecute } from "./log.js";
import { _qrPostback, getLineDisplayName, linkCareworkerRichMenu, replyMessages, replySimple,
         unlinkUserRichMenu } from "./line.js";
import { callAISimple } from "./ai.js";
import { CW_HELP_TEXT, _isAuthorizedCareworker, _replyNotAuthorized } from "./careworker.js";

// ═══════════════════════════════════════════════════════════════
// 5. UserProfiles 管理
// ═══════════════════════════════════════════════════════════════

export async function saveUserProfile(userId, profileData) {
  await safeExecute("saveUserProfile", async () => {
    const chronicStr = Array.isArray(profileData.chronic_diseases)
      ? profileData.chronic_diseases.join(",")
      : (profileData.chronic_diseases || "");

    // 已存在：更新 B–G、I 欄（J 欄 conversation_summary 有給才更新）
    const updated = await sql`
      update ${T.user_profiles} set
        patient_title    = ${profileData.patient_title    || ""},
        relationship     = ${profileData.relationship     || ""},
        disease_stage    = ${profileData.disease_stage    || ""},
        living_situation = ${profileData.living_situation || ""},
        age_range        = ${profileData.age_range        || ""},
        chronic_diseases = ${chronicStr},
        onboarding_done  = ${profileData.onboarding_done ? true : false}
        ${profileData.conversation_summary !== undefined
          ? sql`, conversation_summary = ${profileData.conversation_summary || ""}` : sql``}
      where user_id = ${userId}`;
    if (updated.count > 0) {
      await _cacheProfile(userId, profileData);
      return;
    }

    await sql`
      insert into ${T.user_profiles} (user_id, patient_title, relationship, disease_stage,
        living_situation, age_range, chronic_diseases, joined_at, onboarding_done,
        conversation_summary, role)
      values (${userId},
        ${profileData.patient_title        || ""},
        ${profileData.relationship         || ""},
        ${profileData.disease_stage        || ""},
        ${profileData.living_situation     || ""},
        ${profileData.age_range            || ""},
        ${chronicStr},
        ${new Date()},
        ${profileData.onboarding_done ? true : false},
        ${profileData.conversation_summary || ""},
        ${profileData.role                 || "family"})`;
    await _cacheProfile(userId, profileData);
  });
}

export async function getUserProfile(userId) {
  const cached = await kvGet(`profile_${userId}`);
  if (cached) {
    try { return JSON.parse(cached); } catch (e) {}
  }

  return await safeExecute("getUserProfile", async () => {
    const data = await values(sql`
      select user_id, patient_title, relationship, disease_stage, living_situation, age_range,
             chronic_diseases, joined_at, onboarding_done, conversation_summary, role, display_name
      from ${T.user_profiles} where user_id = ${userId}`);
    const row  = data.find(r => r[0] === userId);
    if (!row) return null;

    const profile = {
      user_id:               row[0],
      patient_title:         row[1],
      relationship:          row[2],
      disease_stage:         row[3],
      living_situation:      row[4],
      age_range:             row[5],
      chronic_diseases:      row[6]
        ? row[6].split(",").map(s => s.trim()).filter(Boolean)
        : [],
      joined_at:             row[7],
      onboarding_done:       row[8] === "TRUE" || row[8] === true,
      conversation_summary:  row[9] || "",
      role:                  row[10] || "family",
      display_name:          row[11] || ""
    };
    await _cacheProfile(userId, profile);
    return profile;
  }, null);
}

export async function _cacheProfile(userId, profile) {
  const toCache = { ...profile };
  if (!Array.isArray(toCache.chronic_diseases)) {
    toCache.chronic_diseases = toCache.chronic_diseases
      ? String(toCache.chronic_diseases).split(",").map(s => s.trim()).filter(Boolean)
      : [];
  }
  if (toCache.conversation_summary === undefined) {
    toCache.conversation_summary = "";
  }
  await kvPut(`profile_${userId}`, JSON.stringify(toCache), 1800);
}

export async function _updateSummaryInSheet(userId, newSummary) {
  await safeExecute("_updateSummaryInSheet", async () => {
    const r = await sql`
      update ${T.user_profiles} set conversation_summary = ${newSummary}
      where user_id = ${userId}`;
    if (r.count === 0) return;
    await kvRemove(`profile_${userId}`);
  });
}

/**
 * 用 AI 摘要整段問答，寫進 UserProfiles conversation_summary（家屬模式用）
 */
export async function updateConversationSummary(userId, fullHistory, existingSummary, userProfile) {
  await safeExecute("updateConversationSummary", async () => {
    if (!fullHistory || fullHistory.length === 0) return;

    const dialogText = fullHistory.map(turn =>
      "照顧者：" + turn.user + "\nbot：" + turn.bot
    ).join("\n---\n");

    const title   = (userProfile && userProfile.patient_title)  || "患者";
    const stage   = (userProfile && userProfile.disease_stage)  || "";
    const chronic = (userProfile && Array.isArray(userProfile.chronic_diseases))
      ? userProfile.chronic_diseases.join("、") : "";

    const summaryPrompt =
      "你是一個照護記錄助手。請把以下這段照顧者與bot的對話，用繁體中文摘要成1-2句話。" +
      "格式：主題（照顧者問什麼）+ 關鍵資訊（病情細節、持續時間等）+ bot建議方向。" +
      "照顧對象稱謂：" + title +
      (stage   ? "，病程：" + stage   : "") +
      (chronic ? "，慢性病：" + chronic : "") + "。" +
      "請直接輸出摘要句子，不要加任何標題或標點說明，不超過60字。\n\n對話內容：\n" + dialogText;

    let summaryText = "";
    try {
      summaryText = (await callAISimple(summaryPrompt, 150, 0.3)).text;
    } catch (e) {
      console.log("⚠️ summary AI 呼叫失敗：" + e.message);
      return;
    }
    if (!summaryText) return;

    const date  = formatDate(new Date(), "Asia/Taipei", "MM/dd");
    const entry = "[" + date + "] " + summaryText;

    const entries = existingSummary
      ? existingSummary.split("\n").filter(s => s.trim())
      : [];
    entries.push(entry);
    const updated = entries.slice(-10).join("\n");

    await _updateSummaryInSheet(userId, updated);
    console.log("✅ summary 更新：" + entry);
  });
}

// ═══════════════════════════════════════════════════════════════
// 6. Onboarding 流程（家屬 5 題）
// ═══════════════════════════════════════════════════════════════

export async function handleNewUser(userId, replyToken) {
  const profile = await getUserProfile(userId);
  if (profile && profile.onboarding_done) {
    await replySimple(replyToken, "歡迎回來！有什麼照顧上的問題都可以問我 💙");
    return;
  }

  await safeExecute("handleNewUser_init", async () => {
    // 不存在才新增一列（其餘欄位空白）
    await sql`
      insert into ${T.user_profiles} (user_id, patient_title, relationship, disease_stage,
        living_situation, age_range, chronic_diseases, joined_at, onboarding_done)
      values (${userId}, '', '', '', '', '', '', ${new Date()}, false)
      on conflict (user_id) do nothing`;
  });

  await _sendOnboardingQ(replyToken, ONBOARDING.Q1, "q1");
}

export async function handleOnboardingPostback(userId, replyToken, params) {
  const step = params.onboard;
  const val  = decodeURIComponent(params.val || "");
  const cacheKey = `onboard_${userId}`;

  let partial = {};
  try { partial = JSON.parse((await kvGet(cacheKey)) || "{}"); } catch (e) {}

  if (step === "q1") {
    const mapped = PATIENT_TITLE_MAP[val] || { title: "他/她", relationship: "其他" };
    partial.patient_title = mapped.title;
    partial.relationship  = mapped.relationship;
    await kvPut(cacheKey, JSON.stringify(partial), 1800);
    await _sendOnboardingQ(replyToken, ONBOARDING.Q2, "q2");

  } else if (step === "q2") {
    partial.disease_stage = val;
    await kvPut(cacheKey, JSON.stringify(partial), 1800);
    await _sendOnboardingQ(replyToken, ONBOARDING.Q3, "q3");

  } else if (step === "q3") {
    partial.living_situation = val;
    await kvPut(cacheKey, JSON.stringify(partial), 1800);
    await _sendOnboardingQ(replyToken, ONBOARDING.Q4A, "q4a");

  } else if (step === "q4a") {
    partial.age_range = (val === "跳過") ? "" : val;
    if (!Array.isArray(partial.chronic_diseases)) partial.chronic_diseases = [];
    await kvPut(cacheKey, JSON.stringify(partial), 1800);
    await _sendQ4B(replyToken, []);

  } else if (step === "q4b") {
    if (!Array.isArray(partial.chronic_diseases)) partial.chronic_diseases = [];

    if (val === "__skip__") {
      partial.chronic_diseases = [];
      partial.onboarding_done  = true;
      await kvRemove(cacheKey);
      await saveUserProfile(userId, partial);
      await replySimple(replyToken, _buildCompletionMsg(partial));

    } else if (val === "__done__") {
      partial.onboarding_done = true;
      await kvRemove(cacheKey);
      await saveUserProfile(userId, partial);
      await replySimple(replyToken, _buildCompletionMsg(partial));

    } else {
      if (!partial.chronic_diseases.includes(val)) {
        partial.chronic_diseases.push(val);
      }
      await kvPut(cacheKey, JSON.stringify(partial), 1800);
      await _sendQ4B(replyToken, partial.chronic_diseases);
    }
  }
}

export async function _sendOnboardingQ(replyToken, questionDef, stepKey) {
  const items = questionDef.options.map(opt =>
    _qrPostback(opt, `onboard=${stepKey}&val=${encodeURIComponent(opt)}`, opt));
  await replyMessages(replyToken, [{ type: "text", text: questionDef.text, quickReply: { items } }]);
}

export async function _sendQ4B(replyToken, selectedDiseases) {
  const remaining = CHRONIC_DISEASES.filter(d => !selectedDiseases.includes(d));

  const text = selectedDiseases.length > 0
    ? `已選：${selectedDiseases.join("、")} ✓\n\n還有其他需要我知道的嗎？`
    : "有沒有需要我知道的慢性病？（可以選多個）";

  const items = remaining.map(d =>
    _qrPostback(d, `onboard=q4b&val=${encodeURIComponent(d)}`, d));

  if (selectedDiseases.length > 0) {
    items.push(_qrPostback("選好了 ✓", "onboard=q4b&val=__done__", "選好了"));
  } else {
    items.push(_qrPostback("跳過這題", "onboard=q4b&val=__skip__", "跳過"));
  }

  await replyMessages(replyToken, [{ type: "text", text, quickReply: { items: items.slice(0, 13) } }]);
}

export function _buildCompletionMsg(partial) {
  const title    = partial.patient_title || "家人";
  const chronic  = Array.isArray(partial.chronic_diseases) && partial.chronic_diseases.length > 0
    ? `\n我也記下了${title}有${partial.chronic_diseases.join("、")}，之後給建議時會一起考慮。`
    : "";

  return `謝謝你！我已經記下來了 🙏\n\n` +
    `之後我會用「${title}」來稱呼你照顧的家人。${chronic}\n\n` +
    `有任何問題或困難，隨時都可以跟我說。\n` +
    `比如：「${title}半夜不睡覺怎麼辦」、「我快撐不住了」，都可以。`;
}

// ═══════════════════════════════════════════════════════════════
// 8. Session 管理
//    v5.10：session 多存 scope（照服員：個案代碼 / "general"）
// ═══════════════════════════════════════════════════════════════

export async function saveUserSession(userId, sessionData) {
  const data = { ...sessionData, lastActive: new Date().toISOString(), history: sessionData.history || [] };
  await kvPut(`session_${userId}`, JSON.stringify(data), 1800);
  return data;
}

export async function getUserSession(userId) {
  const raw = await kvGet(`session_${userId}`);
  try { return raw ? JSON.parse(raw) : null; } catch (e) { return null; }
}

// ═══════════════════════════════════════════════════════════════
// 16. 角色切換（家屬 / 照服員）與 LINE 暱稱
// getLineDisplayName → lib/line.js；backfillDisplayNames、setupRoleColumn → scripts/tools.js
// ═══════════════════════════════════════════════════════════════

export async function _writeDisplayName(userId, name) {
  await safeExecute("_writeDisplayName", async () => {
    await sql`update ${T.user_profiles} set display_name = ${name} where user_id = ${userId}`;
  });
}

export async function saveUserRole(userId, role) {
  await safeExecute("saveUserRole", async () => {
    const exists = (await sql`select 1 from ${T.user_profiles} where user_id = ${userId}`).length > 0;

    if (exists) {
      if (role === "careworker") {
        await sql`update ${T.user_profiles} set role = ${role}, onboarding_done = true where user_id = ${userId}`;
      } else {
        await sql`update ${T.user_profiles} set role = ${role} where user_id = ${userId}`;
      }
    } else {
      await sql`
        insert into ${T.user_profiles} (user_id, patient_title, relationship, disease_stage,
          living_situation, age_range, chronic_diseases, joined_at, onboarding_done,
          conversation_summary, role, display_name)
        values (${userId}, '', '', '', '', '', '', ${new Date()},
          ${role === "careworker" ? true : false}, '', ${role}, ${await getLineDisplayName(userId)})`;
    }
    await kvRemove(`profile_${userId}`);
  });
}

/** Rich Menu 的角色切換 postback：role=family / role=careworker */
export async function handleRoleSwitch(userId, replyToken, role) {
  if (role !== "family" && role !== "careworker") role = "family";

  if (role === "careworker" && !(await _isAuthorizedCareworker(userId))) {
    await _replyNotAuthorized(userId, replyToken);
    return;
  }

  await saveUserRole(userId, role);
  await kvRemove(`session_${userId}`);

  if (role === "careworker") {
    await linkCareworkerRichMenu(userId);
    await replySimple(replyToken,
      "已切換為【照服員模式】🧑‍⚕️\n\n" + CW_HELP_TEXT);
  } else {
    await unlinkUserRichMenu(userId);
    const profile = await getUserProfile(userId);
    const needOnboard = !profile || !profile.onboarding_done ||
                        !(profile.patient_title || "").trim();
    await replySimple(replyToken,
      "已切換為【家屬模式】💙\n\n" +
      "我會像朋友一樣陪你聊照顧上遇到的大小事。" +
      (needOnboard ? "\n\n先跟我說說你照顧的長輩吧，傳任何訊息開始。" : "有什麼想聊的嗎？"));
  }
}
