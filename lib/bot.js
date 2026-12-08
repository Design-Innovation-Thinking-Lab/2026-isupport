// ═══════════════════════════════════════════════════════════════
// GAS §21 主要業務邏輯（processEvent、runQA）、§22 回饋機制、§24 對話記錄、
//     §25 每日統計、§26 健康檢查
// doPost → api/webhook.js
// ═══════════════════════════════════════════════════════════════

import { APP_VERSION, ERROR_LEVELS, ONBOARDING, SHEET_NAMES, formatDate, getConfig } from "./config.js";
import { DB_SCHEMA, sql, T, values, kvGet, kvPut, kvRemove } from "./db.js";
import { logError, notifyAdmin, safeExecute } from "./log.js";
import { _qrPostback, _structuredToPlain, getLineDisplayName, pushMessages, replyMessages,
         replySimple, replyToUser } from "./line.js";
import { buildSystemPrompt, callAI, retrieveRelevantChunks } from "./ai.js";
import { _cacheProfile, _sendOnboardingQ, _updateSummaryInSheet, _writeDisplayName, getUserProfile,
         getUserSession, handleNewUser, handleOnboardingPostback, handleRoleSwitch, saveUserSession,
         updateConversationSummary } from "./profiles.js";
import { _detectScope, _getAllPatients, askScope, getPatientsForCareworker, handleBriefingRequest,
         handleCareworkerCommand, handleCareworkerMenu, handleGroupCheckin, handleReportConfirm,
         resolveScope, startVisitReport } from "./careworker.js";
import { ensureGroup, markGroupLeft } from "./orgsheet.js";

// ═══════════════════════════════════════════════════════════════
// 21. 主要業務邏輯（LINE Webhook）
// ═══════════════════════════════════════════════════════════════

export async function processEvent(event, startTime) {

  // ── Follow 事件 ──
  if (event.type === "follow") {
    await handleNewUser(event.source.userId, event.replyToken);
    return;
  }

  // ── v5.10 被邀請進群組（多機構：記下群組，管理後台再為群組設定機構試算表）──
  if (event.type === "join") {
    if (event.source.groupId) await safeExecute("ensureGroup", () => ensureGroup(event.source.groupId));
    await replySimple(event.replyToken,
      "大家好，我是失智照顧小幫手 💙\n\n" +
      "參與研究的照服員，請在這個群組輸入「報到」兩個字，研究團隊就能幫你開通照服員模式。\n\n" +
      "我只會記錄輸入「報到」的人的 LINE 帳號與群組暱稱，不會讀取或保存群組裡的其他對話。");
    return;
  }

  // ── 被移出群組 ──
  if (event.type === "leave") {
    if (event.source.groupId) await safeExecute("markGroupLeft", () => markGroupLeft(event.source.groupId));
    return;
  }

  // ── Postback 事件 ──
  if (event.type === "postback") {
    const userId     = event.source.userId;
    const replyToken = event.replyToken;
    const params     = Object.fromEntries(
      event.postback.data.split("&").map(p => p.split("="))
    );

    // 角色切換（Rich Menu）
    if (params.role) {
      await handleRoleSwitch(userId, replyToken, params.role);
      return;
    }

    // v5.10 照服員選單按鈕
    if (params.cw) {
      await handleCareworkerMenu(userId, replyToken, params.cw, startTime);
      return;
    }

    // v5.10 提問對象（個案代碼 / general）
    if (params.scope) {
      await resolveScope(userId, replyToken, decodeURIComponent(params.scope), startTime);
      return;
    }

    // v5.10 服務回報確認 / 補充修改
    if (params.vr) {
      await handleReportConfirm(userId, replyToken, params.vr, decodeURIComponent(params.id || ""));
      return;
    }

    // 出發前摘要（點選個案）
    if (params.brief) {
      await handleBriefingRequest(userId, replyToken, decodeURIComponent(params.brief));
      return;
    }

    // 服務回報（點選個案後，等下一則訊息）
    if (params.report) {
      const repCode = decodeURIComponent(params.report);
      const repPatient = (await _getAllPatients()).find(p => p.code === repCode);
      if (repPatient && repPatient.careworkers.indexOf(userId) >= 0) {
        await startVisitReport(userId, replyToken, repPatient);
      } else {
        await replySimple(replyToken, "這個個案不在你的指派名單內。");
      }
      return;
    }

    if (params.onboard) {
      await handleOnboardingPostback(userId, replyToken, params);
      return;
    }

    if (params.improve !== undefined) {
      const aspect  = decodeURIComponent(params.improve || "");
      const preview = decodeURIComponent(params.preview || "");
      await logFeedback(userId, preview, "improve", aspect, "improve_aspect");
      const thanks = {
        "流暢度":   "謝謝！我會讓對話更自然流暢 🙏",
        "實用度":   "謝謝！我會努力給出更實用的建議 🙏",
        "理解力":   "謝謝！我會更努力聽懂你的意思 🙏",
        "沒有意見": "好的，謝謝你的回饋 🙏"
      };
      await replySimple(replyToken, thanks[aspect] || "謝謝你的回饋 🙏");
      return;
    }

    if (params.feedback !== undefined) {
      const rating  = parseInt(params.feedback);
      const preview = decodeURIComponent(params.preview || "");
      await logFeedback(userId, preview, "advice", rating, "quick_reply");
      const pools = {
        "1":  ["謝謝 😊", "太好了！", "謝謝你告訴我 🙏", "很高興有幫到你！"],
        "0":  ["好，再試試。", "嗯。", "了解。"],
        "-1": ["好，下次再想想別的方法。", "了解，我記下來了。", "好。"]
      };
      const pool = pools[String(rating)] || pools["0"];
      const ackText = pool[Math.floor(Math.random() * pool.length)];

      if (rating <= 0) {
        await replyWithImproveQuestion(replyToken, ackText, preview);
      } else {
        await replySimple(replyToken, ackText);
      }
      return;
    }

    if (params.survey === "skip") {
      await replySimple(replyToken, "好，沒關係，有需要再來說。");
    } else if (params.survey === "start") {
      await handleSurveyStep(userId, replyToken, 0);
    } else if (params.survey && params.survey.startsWith("q")) {
      const step  = parseInt(params.survey.substring(1));
      const score = parseInt(params.score || "0");
      await logFeedback(userId, "", "survey", score,
        ["naturalness", "usefulness", "understanding"][step] || `q${step}`);
      await handleSurveyStep(userId, replyToken, step + 1);
    }
    return;
  }

  // ── 文字訊息 ──
  if (event.type !== "message" || event.message.type !== "text") return;

  const source = event.source;
  if (source.type === "group" || source.type === "room") {
    // v5.10：群組報到（只處理「報到」這一句，其他群組訊息一律不讀）
    const t = event.message.text.trim();
    if (t === "報到" || t === "簽到") { await handleGroupCheckin(event); return; }
    // v5.10a：群組內不做問答（避免個案資料出現在群組）；被標註時只提醒改用私訊
    if (/@失智(照顧|症)小幫手/.test(t)) {
      await replySimple(event.replyToken,
        "為了保護個案隱私，我不在群組裡回答問題 🙏\n請直接私訊小幫手，在一對一聊天室使用。");
    }
    return;
  }

  const userId      = source.userId;
  const userMessage = event.message.text.replace("@失智照顧小幫手", "").trim();
  const replyToken  = event.replyToken;

  // 特殊指令
  if (userMessage === "/我的ID" || userMessage === "/我的id" || userMessage === "我的ID") {
    const dispName = await getLineDisplayName(userId);
    await replySimple(replyToken,
      "你的 LINE 暱稱：" + (dispName || "（無法取得）") +
      "\n你的 ID：\n" + userId +
      "\n\n（把這則訊息轉傳給研究團隊，用於個案指派）");
    return;
  }
  if (userMessage === "我是照服員" || userMessage === "/照服員") {
    await handleRoleSwitch(userId, replyToken, "careworker");
    return;
  }
  if (userMessage === "我是家屬" || userMessage === "/家屬" || userMessage === "切換為家屬") {
    await handleRoleSwitch(userId, replyToken, "family");
    return;
  }
  if (userMessage === "/重新開始" || userMessage === "/reset") {
    for (const k of ["session_", "pending_scope_", "pending_report_", "pending_amend_"]) await kvRemove(k + userId);
    await replySimple(replyToken, "好的！我們重新開始。有什麼照顧上的問題都可以問我 🌸");
    return;
  }
  if (userMessage === "/更新資料") {
    await kvRemove(`profile_${userId}`);
    await kvRemove(`session_${userId}`);
    await _sendOnboardingQ(replyToken, ONBOARDING.Q1, "q1");
    return;
  }
  if (userMessage === "/清除記憶") {
    await _updateSummaryInSheet(userId, "");
    await kvRemove(`session_${userId}`);
    await replySimple(replyToken, "好的，我把之前的對話記錄清掉了。\n\n從現在開始重新累積 🌱");
    return;
  }
  if (userMessage === "/關於" || userMessage === "/about") {
    await replySimple(replyToken,
      "我是根據世界衛生組織（WHO）iSupport for Dementia 手冊訓練的照護知識助手。\n\n" +
      "所有建議都來自 WHO 的正式指引，非醫療診斷。如有緊急醫療問題，請聯繫醫師。\n\n" +
      "可用指令：\n" +
      "/更新資料 → 重新填寫基本資料\n" +
      "/清除記憶 → 清空對話記錄摘要\n" +
      "/重新開始 → 清除本輪對話\n" +
      "/我的ID → 查詢自己的暱稱與 ID\n\n" +
      "電腦版沒有下方選單時，直接輸入文字也可切換身分：\n" +
      "「我是家屬」或「我是照服員」");
    return;
  }

  const userProfile = await getUserProfile(userId);

  if (!userProfile || !userProfile.onboarding_done) {
    await _sendOnboardingQ(replyToken, ONBOARDING.Q1, "q1");
    return;
  }

  if (!userProfile.display_name) {
    const dn = await getLineDisplayName(userId);
    if (dn) {
      await _writeDisplayName(userId, dn);
      userProfile.display_name = dn;
      await _cacheProfile(userId, userProfile);
    }
  }

  // 照服員專屬指令與待處理狀態
  if (userProfile.role === "careworker") {
    if (await handleCareworkerCommand(userId, replyToken, userMessage, startTime)) return;
  }

  await runQA(userId, replyToken, userMessage, userProfile, startTime);
}

/**
 * 問答主流程（家屬與照服員共用）
 * v5.10：照服員先確定提問對象（個案 / 一般），對象不明時先問
 */
export async function runQA(userId, replyToken, userMessage, userProfile, startTime) {
  const isCw = userProfile && userProfile.role === "careworker";
  let session = await getUserSession(userId);

  // ── v5.10 提問對象 ──
  let scope = "", scopePatient = null, scopeSource = "";
  if (isCw) {
    const patients = await getPatientsForCareworker(userId);
    const detected = _detectScope(userId, userMessage, session, patients);
    if (!detected) {
      await askScope(userId, replyToken, userMessage, patients);
      return;
    }
    if (!session || session.scope !== detected.code) session = { scope: detected.code, topic: "", history: [] };
    scope = detected.code;
    scopeSource = detected.source;
    if (scope !== "general") {
      scopePatient = patients.find(p => p.code === scope) || null;
      if (!scopePatient) { scope = "general"; session = { scope, topic: "", history: [] }; }
    }
  }

  const history = (session && session.history) ? session.history : [];
  const isFirstTurn = history.length === 0;

  const sessionTopic = isFirstTurn
    ? userMessage
    : (session.topic || userMessage);

  // RAG（短訊息合併上一輪脈絡）
  const isShortMessage = userMessage.length < 15
    && history.length > 0
    && session && session.topic && session.topic !== userMessage;
  const ragQuery = isShortMessage
    ? history[history.length - 1].user + " " + userMessage
    : userMessage;
  const ragMode = isShortMessage ? "context" : "direct";

  let relevantChunks = [];
  try {
    relevantChunks = (await retrieveRelevantChunks(ragQuery, 2)) || [];
  } catch (e) {
    await logError(ERROR_LEVELS.WARN, "retrieveRelevantChunks", e.message, { ragQuery });
  }

  const systemPrompt = await buildSystemPrompt(relevantChunks, userProfile,
    isCw ? { scope, patient: scopePatient } : null);

  const aiResult    = await callAI(systemPrompt, history, userMessage);
  const botResponse = aiResult.text;

  const cfg = getConfig();
  await saveUserSession(userId, {
    scope,
    topic:   sessionTopic,
    history: [...history, { user: userMessage, bot: botResponse }].slice(-cfg.maxHistory)
  });

  // v5.10：照服員新話題的第一則回覆，標示這次的對象
  let tailNote = "";
  if (isCw && isFirstTurn) {
    tailNote = scope === "general"
      ? "— 對象：一般問題（未套用個案資料）\n要針對個案，請按選單「個案提問」"
      : "— 對象：" + scopePatient.name + "（已參考個案資料）\n要換對象，請按選單「個案提問」或「一般問題」";
  }
  await replyToUser(replyToken, botResponse, aiResult.structured, tailNote);

  const responseTime = Date.now() - startTime;
  const responseMode = aiResult.structured
    ? (aiResult.structured.mode || "advice") : "fallback";
  await logConversation(
    userId, userMessage, botResponse,
    relevantChunks.map(c => c.chunkId).join(", "),
    ragMode, responseMode, responseTime,
    aiResult.inputTokens, aiResult.outputTokens, aiResult.model,
    isCw ? scope : "",
    isCw ? (scope === "general" ? "一般問題" : (scopePatient ? scopePatient.name : "")) : "",
    isCw ? scopeSource : ""
  );

  // v5.10：一般問題另存問題集
  if (isCw && scope === "general") {
    await logGeneralQuestion(userId, userMessage, responseMode,
      _structuredToPlain(aiResult.structured) || botResponse,
      relevantChunks.map(c => c.chunkId).join(", "));
  }

  // 跨對話記憶摘要：只給家屬（v5.10：照服員不寫，避免多位個案混在同一份摘要）
  if (!isCw && responseMode === "advice") {
    await updateConversationSummary(
      userId,
      [...history, { user: userMessage, bot: botResponse }],
      userProfile.conversation_summary || "",
      userProfile
    );
  }

  if (responseMode === "advice") {
    const count = await incrementAdviceCount(userId);
    await sendQuickReplyRating(userId, userMessage);
    if (count > 0 && count % 5 === 0) await sendSurveyInvite(userId);
  }
}

// ═══════════════════════════════════════════════════════════════
// 22. 回饋機制
// ═══════════════════════════════════════════════════════════════

export async function incrementAdviceCount(userId) {
  const key   = `advice_count_${userId}`;
  const next  = parseInt((await kvGet(key)) || "0") + 1;
  // MIGRATION: TTL 沿用原碼的 30 天。注意 GAS CacheService 文件上限為 6 小時，原系統實際效果可能較短。
  await kvPut(key, String(next), 60 * 60 * 24 * 30);
  return next;
}

export async function sendQuickReplyRating(userId, userMessagePreview) {
  const preview = encodeURIComponent(userMessagePreview.substring(0, 20));
  await pushMessages(userId, [{
    type: "text", text: "這個建議有幫到你嗎？",
    quickReply: { items: [
      _qrPostback("👍 有幫助", `feedback=1&preview=${preview}`, "👍"),
      _qrPostback("還好",      `feedback=0&preview=${preview}`, "還好"),
      _qrPostback("👎 沒幫助", `feedback=-1&preview=${preview}`, "👎")
    ]}
  }]);
}

export async function sendSurveyInvite(userId) {
  await pushMessages(userId, [{
    type: "text", text: "你已經用了一段時間了，有沒有 2 分鐘可以回饋一下？",
    quickReply: { items: [
      _qrPostback("好，來填", "survey=start", "好，來填"),
      _qrPostback("下次再說", "survey=skip", "下次再說")
    ]}
  }]);
}

export async function handleSurveyStep(userId, replyToken, step) {
  const questions = [
    "（1/3）這個小幫手說話的方式自然嗎？\n\n1 = 完全不、5 = 非常",
    "（2/3）建議對你有實際幫助嗎？\n\n1 = 完全沒有、5 = 非常有",
    "（3/3）你覺得它有理解你在說什麼嗎？\n\n1 = 完全沒有、5 = 非常有"
  ];

  if (step < questions.length) {
    await replyMessages(replyToken, [{
      type: "text", text: questions[step],
      quickReply: { items: [1, 2, 3, 4, 5].map(n =>
        _qrPostback(`${n}`, `survey=q${step}&score=${n}`, `${n}`)) }
    }]);
  } else {
    await replySimple(replyToken, "謝謝你的回饋，對改善這個小幫手很有幫助 🙏");
  }
}

export async function logFeedback(userId, userMessagePreview, responseMode, rating, feedbackType) {
  await safeExecute("logFeedback", async () => {
    // MIGRATION: rating 欄位是 text（試算表中混有數字與文字），數字以字串寫入
    await sql`
      insert into ${T.feedback} ("timestamp", user_id, conv_row_id, user_message_preview,
        response_mode, rating, feedback_type)
      values (${new Date()}, ${userId}, '', ${userMessagePreview}, ${responseMode},
        ${String(rating)}, ${feedbackType})`;
  });
}

export async function replyWithImproveQuestion(replyToken, ackText, preview) {
  const enc = encodeURIComponent((preview || "").substring(0, 20));
  const mk  = label => _qrPostback(label, `improve=${encodeURIComponent(label)}&preview=${enc}`, label);
  await replyMessages(replyToken, [
    { type: "text", text: ackText },
    { type: "text", text: "你認為 AI 在哪個部分還需要加強？",
      quickReply: { items: [mk("流暢度"), mk("實用度"), mk("理解力"), mk("沒有意見")] } }
  ]);
}

// ═══════════════════════════════════════════════════════════════
// 24. 對話記錄（費用依模型區分）
//     v5.10：第 15 欄 question_scope（照服員：個案代碼 / general）
// backfillConversationLabels → scripts/tools.js
// ═══════════════════════════════════════════════════════════════

export async function logConversation(userId, userMessage, botResponse,
  chunksUsed, ragMode, responseMode, responseTimeMs,
  inputTokens, outputTokens, model, questionScope, scopeName, scopeSource) {

  await safeExecute("logConversation", async () => {
    // v5.10b：有對象代碼但沒給名稱（出發前摘要、服務回報）→ 自動補名稱
    if (questionScope && !scopeName) scopeName = await _scopeLabel(questionScope);

    const [INPUT_PRICE, OUTPUT_PRICE] = (model || "").includes("claude")
      ? [0.80, 4.00] : [0.30, 2.50];
    const TWD = parseFloat(process.env.USD_TWD_RATE || "32");

    inputTokens  = inputTokens  || 0;
    outputTokens = outputTokens || 0;
    const costUsd = (inputTokens / 1e6) * INPUT_PRICE + (outputTokens / 1e6) * OUTPUT_PRICE;
    const costTwd = costUsd * TWD;

    await sql`
      insert into ${T.conversations} ("timestamp", user_id, user_name, user_message, bot_response,
        chunks_used, rag_mode, response_mode, response_time_ms,
        input_tokens, output_tokens, total_tokens, cost_usd, cost_twd,
        question_scope, scope_name, scope_source)
      values (${new Date()}, ${userId}, ${(await getLineDisplayName(userId)) || ""}, ${userMessage}, ${botResponse},
        ${chunksUsed}, ${ragMode}, ${responseMode}, ${responseTimeMs},
        ${inputTokens}, ${outputTokens}, ${inputTokens + outputTokens},
        ${Math.round(costUsd * 1e6) / 1e6},
        ${Math.round(costTwd * 1e4) / 1e4},
        ${questionScope || ""},
        ${scopeName || ""},
        ${scopeSource || ""})`;
    // v5.10c：研究資料全部保留，不再自動刪除舊紀錄（原本超過 2000 列會刪最舊的）
  });
}

/** v5.10b：對象代碼 → 可讀名稱 */
export async function _scopeLabel(code) {
  if (!code) return "";
  if (code === "general") return "一般問題";
  const p = (await _getAllPatients()).find(x => x.code === code);
  return p ? p.name : "";
}

/** v5.10：照服員一般問題集 */
export async function logGeneralQuestion(userId, question, responseMode, botReply, chunksUsed) {
  await safeExecute("logGeneralQuestion", async () => {
    await sql`
      insert into ${T.general_questions} ("timestamp", careworker_id, careworker_name,
        question, response_mode, bot_reply, chunks_used)
      values (${new Date()}, ${userId}, ${await getLineDisplayName(userId)},
        ${question}, ${responseMode}, ${String(botReply || "").substring(0, 2000)}, ${chunksUsed})`;
  });
}

// ═══════════════════════════════════════════════════════════════
// 25. 每日統計（Vercel Cron：api/cron/daily-stats.js，每天 01:00 台北時間）
// ═══════════════════════════════════════════════════════════════

export async function writeDailyStats() {
  await safeExecute("writeDailyStats", async () => {
    // MIGRATION: Vercel 為 UTC；台北無日光節約時間，「現在 − 1 天」再以台北時區格式化，結果與 GAS 相同
    const now       = new Date();
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    const dateStr  = formatDate(yesterday, "Asia/Taipei", "yyyy-MM-dd");
    const dayStart = new Date(dateStr + "T00:00:00+08:00");
    const dayEnd   = new Date(dateStr + "T23:59:59+08:00");

    // MIGRATION: 時間篩選改在 SQL（同樣是 dayStart ≤ ts ≤ dayEnd），彙總邏輯不變
    const dayData = await values(sql`
      select "timestamp", user_id, user_name, user_message, bot_response, chunks_used, rag_mode,
             response_mode, response_time_ms, input_tokens, output_tokens, total_tokens,
             cost_usd, cost_twd
      from ${T.conversations}
      where "timestamp" >= ${dayStart} and "timestamp" <= ${dayEnd}
      order by id`);
    if (dayData.length === 0) return;

    const totalMessages     = dayData.length;
    const uniqueUsers       = new Set(dayData.map(r => r[1])).size;
    const avgResponseMs     = Math.round(dayData.reduce((s, r) => s + (r[8] || 0), 0) / totalMessages);
    const totalInputTokens  = dayData.reduce((s, r) => s + (r[9]  || 0), 0);
    const totalOutputTokens = dayData.reduce((s, r) => s + (r[10] || 0), 0);
    const totalCostUsd      = dayData.reduce((s, r) => s + (r[12] || 0), 0);
    const totalCostTwd      = dayData.reduce((s, r) => s + (r[13] || 0), 0);

    const topicCount = {};
    dayData.forEach(r => {
      (r[5] || "").split(",").map(s => s.trim()).filter(Boolean)
        .forEach(c => { topicCount[c] = (topicCount[c] || 0) + 1; });
    });
    const topTopics = Object.entries(topicCount)
      .sort((a, b) => b[1] - a[1]).slice(0, 3)
      .map(([c, n]) => `${c}(${n})`).join(", ") || "無";

    // MIGRATION: 「已存在」檢查改以 date 主鍵查詢
    const existing = await sql`select 1 from ${T.stats} where date = ${dateStr}`;
    if (existing.length) { console.log(`⚠️ ${dateStr} 統計已存在`); return; }

    await sql`
      insert into ${T.stats} (date, total_messages, unique_users, avg_response_ms, top_topics,
        input_tokens, output_tokens, total_tokens, total_cost_usd, total_cost_twd)
      values (${dateStr}, ${totalMessages}, ${uniqueUsers}, ${avgResponseMs}, ${topTopics},
        ${totalInputTokens}, ${totalOutputTokens}, ${totalInputTokens + totalOutputTokens},
        ${Math.round(totalCostUsd * 1e6) / 1e6}, ${Math.round(totalCostTwd * 100) / 100})`;
    console.log(`✅ ${dateStr} 統計：${totalMessages} 則 / ${uniqueUsers} 位用戶`);
  });
}

// ═══════════════════════════════════════════════════════════════
// 26. 健康檢查（Vercel Cron：api/cron/health-check.js，每天一次）
// ═══════════════════════════════════════════════════════════════

export async function healthCheck() {
  const cfg = getConfig(); const issues = [];
  if (!cfg.lineToken) issues.push("缺少 LINE_TOKEN");
  if (!cfg.claudeApiKey && !cfg.geminiApiKey) issues.push("缺少 CLAUDE_API_KEY 或 GEMINI_API_KEY");
  // MIGRATION: SHEET_ID → DATABASE_URL；缺工作表時原本會 initializeAllSheets() 自動建立，
  //   現在只回報缺少的資料表（請執行 db/schema.sql）
  if (!cfg.databaseUrl) issues.push("缺少 DATABASE_URL");

  if (cfg.databaseUrl) {
    const existing = (await sql`
      select table_name from information_schema.tables where table_schema = ${DB_SCHEMA}`)
      .map(r => r.table_name);
    for (const name of [...Object.values(SHEET_NAMES), "kv"]) {
      if (existing.indexOf(name) < 0) issues.push(`缺少資料表：${name}（請執行 db/schema.sql）`);
    }
    if (existing.indexOf(SHEET_NAMES.KNOWLEDGE_BASE) >= 0) {
      const kb = await sql`select count(*)::int as n from ${T.knowledge_base}`;
      if (kb[0].n < 1) issues.push("⚠️ 知識庫空白！請執行 importKnowledgeBase()");
    }
  }
  if (!(await kvGet("RICHMENU_CW_ID"))) issues.push("尚未建立照服員選單（setupCareworkerRichMenu）");

  const result = { timestamp: new Date().toISOString(), version: APP_VERSION,
    status: issues.length === 0 ? "✅ 系統正常" : "⚠️ 有問題", issues };
  await logError(issues.length ? ERROR_LEVELS.WARN : ERROR_LEVELS.INFO,
    "healthCheck", result.status, result);
  console.log(JSON.stringify(result, null, 2));

  if (issues.length > 0) {
    await notifyAdmin(
      // MIGRATION: 指定 Asia/Taipei（Vercel 為 UTC）
      `⚠️ [${APP_VERSION} 健康檢查]\n狀態：${result.status}\n問題：\n${issues.map(i => "・" + i).join("\n")}\n時間：${new Date().toLocaleString("zh-TW", { timeZone: "Asia/Taipei" })}`
    );
  }

  return result;
}
