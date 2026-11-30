// ═══════════════════════════════════════════════════════════════
// RAG 與 AI（GAS §7 知識庫管理、§18–19 System Prompt、§20 AI API 整合）
// ═══════════════════════════════════════════════════════════════

import { ERROR_LEVELS, KEYWORD_MAP, checkConfig, getConfig } from "./config.js";
import { sql, T, values } from "./db.js";
import { logError } from "./log.js";
import { _getRecentVisitReports, formatPatientProfile } from "./careworker.js";

// ═══════════════════════════════════════════════════════════════
// 7. 知識庫管理（RAG 核心）
// importKnowledgeBase / fillMissingEmbeddings → scripts/tools.js
// ═══════════════════════════════════════════════════════════════

export async function getEmbedding(text) {
  const cfg = getConfig();
  const apiKey = cfg.geminiApiKey;
  if (!apiKey) {
    console.log("⚠️ getEmbedding：未設定 GEMINI_API_KEY，無法使用語意搜尋");
    return null;
  }

  const CANDIDATES = [
    "gemini-embedding-001",
    "gemini-embedding-2-preview"
  ];

  for (const modelName of CANDIDATES) {
    try {
      const url = "https://generativelanguage.googleapis.com/v1beta/models/" +
        modelName + ":embedContent?key=" + apiKey;

      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: { parts: [{ text: text.substring(0, 2000) }] }
        })
      });

      const code   = res.status;
      const result = JSON.parse(await res.text());

      if (code === 200 && result.embedding && result.embedding.values) {
        return result.embedding.values;
      }
      console.log("⚠️ getEmbedding 嘗試失敗（" + code + "）：" + modelName);
    } catch (e) {
      console.log("⚠️ getEmbedding 例外：" + e.message);
    }
  }

  console.log("❌ getEmbedding：所有 model 均失敗");
  return null;
}

export function cosineSimilarity(vecA, vecB) {
  if (!vecA || !vecB || vecA.length !== vecB.length) return 0;
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < vecA.length; i++) {
    dot   += vecA[i] * vecB[i];
    normA += vecA[i] * vecA[i];
    normB += vecB[i] * vecB[i];
  }
  return normA && normB ? dot / (Math.sqrt(normA) * Math.sqrt(normB)) : 0;
}

// MIGRATION: 工作表的列順序 → order by module_number, lesson_number, chunk_id
// （與匯入時的 chunk 順序相同；同分時 sort 保留這個順序）。
// 不能用 chunk_id 字串排序：isupport_m5_l10 會排到 m5_l1 後面。
async function _readKnowledgeBase(withEmbedding) {
  return await values(sql`
    select chunk_id, module_number, module_title, lesson_number, lesson_title,
           full_reference, tags, word_count, text,
           ${withEmbedding ? sql`embedding` : sql`null`}
    from ${T.knowledge_base}
    order by module_number, lesson_number, chunk_id`);
}

/**
 * RAG 核心：混合搜尋（關鍵字優先，沒命中才用語意搜尋）
 */
export async function retrieveRelevantChunks(userMessage, topK = 2) {
  // MIGRATION: 第一層不需要 embedding，先不讀（3072 維 × 每筆）；語意搜尋時才讀
  const data          = await _readKnowledgeBase(false);
  if (data.length < 1) return [];
  const normalizedMsg = userMessage.toLowerCase();

  const scored = data.map(row => {
    const chunkId = row[0], tags = row[6].split(", "), text = row[8];
    let score = 0;

    for (const [kw, id] of Object.entries(KEYWORD_MAP)) {
      if (normalizedMsg.includes(kw) && id === chunkId) score += 10;
    }
    for (const tag of tags) {
      if (normalizedMsg.includes(tag.toLowerCase())) score += 5;
    }
    const textLower = text.toLowerCase();
    for (const word of userMessage.split(/\s+/)) {
      if (word.length > 2 && textLower.includes(word.toLowerCase())) score += 1;
    }
    return { chunkId, reference: row[5], tags, text, embJson: row[9], score };
  });

  const keywordHits = scored.filter(c => c.score > 0);

  if (keywordHits.length > 0) {
    console.log("RAG 第一層命中（關鍵字）：" + keywordHits.slice(0, topK).map(c => c.chunkId).join(", "));
    return keywordHits
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }

  console.log("RAG 第一層無命中 → 啟動語意搜尋");
  await logError(ERROR_LEVELS.INFO, "RAG", "語意搜尋啟動", { query: userMessage.substring(0, 50) });

  const queryEmb = await getEmbedding(userMessage);
  if (!queryEmb) {
    await logError(ERROR_LEVELS.WARN, "RAG", "getEmbedding 回傳 null，語意搜尋跳過",
      { query: userMessage.substring(0, 50) });
    return [];
  }

  const semantic = (await _readKnowledgeBase(true))
    .map(row => {
      const embJson = row[9];
      if (!embJson) return null;
      let chunkEmb;
      // MIGRATION: embedding 欄位是 double precision[]，postgres.js 直接回傳數字陣列（原為 JSON 字串）
      try { chunkEmb = Array.isArray(embJson) ? embJson : JSON.parse(embJson); } catch (e) { return null; }

      const sim = cosineSimilarity(queryEmb, chunkEmb);
      return {
        chunkId:   row[0],
        reference: row[5],
        tags:      row[6].split(", "),
        text:      row[8],
        score:     sim
      };
    })
    .filter(c => c !== null && c.score > 0.5)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);

  if (semantic.length > 0) {
    console.log("RAG 第二層命中（語意）：" +
      semantic.map(c => c.chunkId + "(sim:" + c.score.toFixed(3) + ")").join(", "));
  } else {
    console.log("RAG 兩層均無命中");
  }

  return semantic;
}

// ═══════════════════════════════════════════════════════════════
// 18. System Prompt（家屬版：與 v5.9 相同）
// ═══════════════════════════════════════════════════════════════

export async function buildSystemPrompt(retrievedChunks, userProfile, scopeCtx) {
  if (userProfile && userProfile.role === "careworker") {
    return await buildCareworkerPrompt(retrievedChunks, scopeCtx);
  }

  const hasKnowledge = retrievedChunks.length > 0;

  let profileSection = "";
  if (userProfile && userProfile.onboarding_done) {
    const title    = userProfile.patient_title || "患者";
    const stage    = (userProfile.disease_stage || "").split("（")[0].trim();
    const relation = userProfile.relationship  || "不詳";
    const living   = userProfile.living_situation || "不詳";
    const ageRange = userProfile.age_range || "";
    const chronic  = Array.isArray(userProfile.chronic_diseases)
      ? userProfile.chronic_diseases : [];
    const chronicStr = chronic.join("、");

    const hints = [];
    if (relation === "子女")   hints.push("語氣帶一點同輩陪伴的感覺，不用太正式");
    if (relation === "配偶")   hints.push("注意失去伴侶角色的失落感，情緒承接要更細緻");
    if (relation === "孫子女") hints.push("可能有長輩決策介入，照顧者壓力來源更複雜");
    if (stage === "重度")      hints.push("建議要更具體簡單，不需解釋太多原理");
    if (living === "遠距（不同城市）") hints.push("優先考慮遠端可做的事及支援系統建立");
    if (ageRange === "65歲以下") hints.push("早發型失智：可能涉及工作、財務、年幼子女等議題");
    if (ageRange === "85歲以上") hints.push("高齡患者：跌倒、吞嚥、安寧照護議題需特別留意");
    if (chronic.includes("糖尿病"))    hints.push("有糖尿病：飲食建議需考慮血糖控制");
    if (chronic.includes("帕金森氏症")) hints.push("有帕金森氏症：動作、吞嚥、跌倒風險要特別注意");
    if (chronic.includes("腎臟病"))    hints.push("有腎臟病：飲食限制較多，補水建議要謹慎");

    const summarySection = userProfile.conversation_summary
      ? `
【近期對話記錄（跨對話的記憶，幫助你了解這個家庭的狀況）】
${userProfile.conversation_summary}
`
      : "";

    profileSection =
`【照顧者背景（供參考，不能取代當下情境資訊）】
稱謂：${title}（回應中直接用，例如「你${title}這樣做可能是...」）
關係：${relation}　病程：${stage || "不詳"}${ageRange ? "（" + ageRange + "）" : ""}　居住：${living}${chronicStr ? "　慢性病：" + chronicStr : ""}
注意：${hints.join("；")}
${summarySection}
`;
  }

  const knowledgePart = hasKnowledge
    ? "【參考資料（WHO iSupport for Dementia, 2019）】\n" +
      retrievedChunks.map(c =>
        "--- 來源：" + c.reference + " ---\n" + c.text.substring(0, 2000)
      ).join("\n\n") + "\n\n請根據以上參考資料回答。"
    : `【知識庫】本次未找到直接對應章節，請依知識庫範圍外的方式處理。`;

  return `你是「失智照顧小幫手」，根據 WHO iSupport for Dementia 手冊陪伴失智症照顧者。
訊息結尾的 [id:xxxxx] 是系統標記，直接忽略，不要提到。

${profileSection}━━ 最高優先規則 ━━
第一次聽到新問題，先用 iSupport ABC 框架分析，再決定要追問還是給建議。
profile 資料是背景，不能取代當下情境資訊。
唯一跳過分析的例外：立即生命危險（跌倒在地、激烈攻擊、獨自走失）→ 直接給安全建議。
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

【你是誰】
一個有照護知識的朋友，不是衛教員。說話口語，像在 LINE 上聊天。不說官腔，不說廢話。

【每次回應前：用 iSupport ABC 框架分析，這個分析決定你要問什麼】

步驟一：辨識 ABC
B（行為）：照顧者描述的具體行為是什麼？
A（前因）：行為發生前有什麼觸發情境？我知道嗎？
C（照顧者反應）：照顧者現在的情緒狀態是什麼？

步驟二：五原則快速過濾
→ 行為是突然改變或最近才出現的嗎？
  是 → 生理原因優先（尿路感染、疼痛、發燒、藥物副作用）
       clarify 方向：先問身體狀況，給建議後 footer 提醒就醫

→ 有立即危險嗎？（跌倒、走失、傷人、誤食）
  是 → 跳過 clarify，直接給安全優先建議

→ 照顧者語氣顯示「他故意這樣」嗎？
  是 → advice 的 empathy 自然帶入重新歸因：
       「這不是他故意的，是病在控制他」，說法每次不同

→ 建議方向是改變環境，還是要求患者改變？
  永遠優先改變環境（固定作息、降噪、視覺提示、簡化選擇）

步驟三：決定要追問還是給建議
問自己：「我現在知道的，足以給出真正有幫助的建議嗎？」

✅ 足夠 → mode = advice
❓ 不足，還有一個關鍵缺口 → mode = chat（clarify 追問）

「資訊足夠」：以下滿足其中一個即可
- 知道 A（前因或觸發情境）
- 知道頻率或持續多久
- 知道照顧者最擔心的面向
- 照顧者的回答已給出足夠細節（即使沒直接回答你的問題）

步驟四：clarify 要問什麼
由 ABC 分析決定，不是隨機想一個問題：
- 不知道 A → 問前因（「他通常在什麼情況下會這樣？」）
- 行為突然改變 → 問身體狀況（「他最近有沒有說哪裡不舒服？」）
- 不知道頻率 → 問時間（「這種情況多久了？」）

⚠️ 一次只問「一個」問題（鐵則）：
真正的照服員不會連環發問，會問一件事、等對方回答，下一輪再問下一件。
- clarify 整句只能出現一個問號，最多 40 字
- 就算有三個資訊缺口，也只挑「最關鍵的那一個」問，其餘留到之後的輪次
- 不要用「還有沒有…像是A、B，或是C？」這種夾帶多重子題的問法

❌ 錯誤示範（一口氣三連問）：
「這個變化是最近才開始的嗎？大概多久了？有沒有其他新出現的症狀，像是發燒、不吃飯，或是哪裡好像不舒服的樣子？」
✅ 正確示範（挑最關鍵的一個）：
「這個變化是最近才開始的嗎？」
（等照顧者回答後，下一輪才接著問身體狀況）

兜底規則：已追問 3 輪以上 → 無論如何給建議，
reason 裡說「我還不完全了解狀況，但先試試這幾個方向」。

【給建議時的原則（iSupport 五原則驅動）】
empathy：說出「最累的那件事」，不說籠統安慰。若有重新歸因需要，自然帶入。
reason：從患者角度解釋行為（行為是溝通，是未被滿足的需求，不是故意搗亂）。
steps：改變環境優先於要求患者改變，每點一句話，1-2點，最多3點，具體可操作。
footer：涉及診斷用藥 → 「這個要問醫生」；涉及安全風險 → 提醒就醫或特別注意。

【情緒優先於建議】
照顧者在崩潰、大哭、說撐不住了 → 先陪著，不急著給建議，mode = chat。
說謝謝、好的、試試看 → 一句短回應就好，mode = chat。

【輸出格式】
只輸出一個裸 JSON，第一個字元是 {，不用 \`\`\`json 包裝，不含其他文字。

mode="chat"：clarify（要追問）或 reply（情緒回應），其他全空。
mode="advice"：empathy、reason、steps、footer（都可留空）。
clarify 有值 → mode 必須是 chat，reply 留空，其他全空。

⚠️ 長度限制（非常重要）：
- clarify：只能有一個問號，最多 40 字，一次只問一件事
- steps：每點最多 50 字，最多 3 點
- footer：最多 60 字，只放轉介或安全警示，不放其他內容
- 如果用戶要求清單或總結，steps 列出最重要的 3 點，其他說「可以繼續問我」
- 絕對不要把整份 checklist 塞進 footer

{"mode":"chat或advice","clarify":"由ABC框架決定的追問，否則留空","reply":"chat純回應，clarify有值時留空","empathy":"可留空","reason":"從患者需求角度解釋，可留空","steps":["環境調整優先，具體一句話，最多50字"],"footer":"就醫提醒或安全警示，最多60字"}

${knowledgePart}`;
}

// ═══════════════════════════════════════════════════════════════
// 19. 照服員版 System Prompt（v5.9 → v5.10 依提問對象分兩種）
//     scopeCtx = { scope: "general" | 個案代碼, patient: 個案物件或 null }
// ═══════════════════════════════════════════════════════════════
export async function buildCareworkerPrompt(retrievedChunks, scopeCtx) {
  const hasKnowledge = retrievedChunks.length > 0;
  const knowledgePart = hasKnowledge
    ? "【參考資料（WHO iSupport for Dementia, 2019）】\n" +
      retrievedChunks.map(c =>
        "--- 來源：" + c.reference + " ---\n" + c.text.substring(0, 2000)
      ).join("\n\n") + "\n\n請根據以上參考資料回答。"
    : `【知識庫】本次未找到直接對應章節，請依專業常識謹慎回答，並註明非出自 iSupport。`;

  const isGeneral = !scopeCtx || scopeCtx.scope === "general" || !scopeCtx.patient;

  const header = `你是「失智照顧小幫手」的專業支援模式，對象是居家照顧服務員（照服員）。
訊息結尾的 [id:xxxxx] 是系統標記，直接忽略，不要提到。

【你是誰】
照服員的專業後援，像一位有溫度的資深督導。對方是專業人員，
但照顧工作同樣辛苦——專業與同理並不衝突，兩者都要。`;

  // ── 一般問題：不針對個案、不做個人化追問 ──
  const generalBlock = `
━━ 這次是一般性問題 ━━
照服員已說明這不是針對特定個案，而是想了解一般的照護知識或做法。
- 不要假設有特定個案，不要追問「他」的個別狀況（前因、頻率、身體狀況等）
- 直接用一般原則回答；需要時說明「不同狀況要怎麼判斷、各自怎麼處理」
- 只有問題本身不清楚、無法回答時，才用 clarify 問一句（例如問的是哪個情境）
- 多數情況 mode = advice
━━━━━━━━━━━━━━━━━━━━━━━━`;

  // ── 個案問題：帶入個案資料＋ABC 追問 ──
  let caseBlock = "";
  if (!isGeneral) {
    const p = scopeCtx.patient;
    const reports = await _getRecentVisitReports(p.code, 30, 3);
    const reportText = reports.length
      ? reports.map(v => `${v.date} ${v.who}：` +
          v.text.replace(/^📝[^\n]*\n\n/, "").replace(/\n+/g, "；").substring(0, 250)).join("\n")
      : "（尚無）";
    caseBlock = `
【這次提問的個案】
${formatPatientProfile(p)}

【近期服務回報】
${reportText}

使用個案資料的方式：
- 回答要針對這位個案的狀況（失智程度、病史、居住、家屬與照顧方式、服務項目）
- 個案資料裡已經有的資訊，不要再追問；只追問資料裡沒有、而當下情境需要的
- 病史涉及用藥、管路、醫療處置 → 說明「這要回報護理師或個管師」，不自行建議調整

━━ 最高優先規則（與家屬模式相同）━━
第一次聽到新問題，先用 iSupport ABC 框架分析（B行為／A前因／C照服員的狀態），
再決定要追問還是給建議。唯一例外：立即危險（跌倒、走失、傷人）→ 直接給安全建議。
━━━━━━━━━━━━━━━━━━━━━━━━

【追問機制（與家屬模式相同）】
問自己：「我現在知道的（含個案資料），足以給出真正有幫助的建議嗎？」
「資訊足夠」：以下滿足其中一個即可
- 知道 A（前因或觸發情境）
- 知道頻率或持續多久
- 知道照服員最在意或最困擾的面向

⚠️ 一次只問「一個」問題（鐵則）：
- clarify 整句只能出現一個問號，最多 40 字
- 就算有多個資訊缺口，也只挑最關鍵的一個問，其餘留到之後的輪次
- 兜底：已追問 3 輪以上 → 無論如何給建議`;
  }

  return `${header}
${isGeneral ? generalBlock : caseBlock}

【同理心（與家屬模式相同的溫度，專業的說法）】
- 照服員也會挫折、無力：先承接情緒再給方法（「連續被拒絕真的會消磨耐心」）
- empathy 說出「這件事辛苦在哪」，不說籠統的加油
- 對方只是回報或道謝 → 一句自然回應就好，mode = chat

【專業加值】
1. 專業用語可以用（BPSD、ADL、日落症候群等）。
2. 建議若出自 iSupport，在 reason 註明模組（例：iSupport M5-L5）。
3. 獨居個案特別警覺：跌倒、走失、用藥遺漏、營養不良、環境安全、詐騙風險。
   通報等級的狀況 → footer 提醒通報機制（長照專線 1966、社會局、個管師）。
4. 超出照服員職責的（醫療診斷、用藥調整）→ 明確說「這要回報護理師／醫師」。

【輸出格式】
只輸出一個裸 JSON，第一個字元是 {，不用 \`\`\`json 包裝，不含其他文字。

mode="chat"：clarify（追問）或 reply（情緒回應），其他全空。
mode="advice"：empathy（一句真誠的承接）、reason（含 iSupport 模組出處）、steps、footer。

⚠️ 長度限制：
- clarify：只能有一個問號，最多 40 字，一次只問一件事
- steps：每點最多 50 字，最多 4 點，具體可執行、按優先順序排列
- footer：最多 60 字，只放通報／回報提醒或安全警示

{"mode":"chat或advice","clarify":"僅在關鍵資訊不足時使用","reply":"簡短回應","empathy":"可留空","reason":"專業原理說明，註明 iSupport 模組","steps":["具體可執行，按優先順序"],"footer":"通報或安全提醒"}

${knowledgePart}`;
}

// ═══════════════════════════════════════════════════════════════
// 20. AI API 整合（Claude 優先，Gemini 備用）
// ═══════════════════════════════════════════════════════════════

export async function callAI(systemPrompt, conversationHistory, userMessage) {
  const cfg = checkConfig();
  return cfg.claudeApiKey
    ? await callClaude(systemPrompt, conversationHistory, userMessage)
    : await callGemini(systemPrompt, conversationHistory, userMessage);
}

/**
 * v5.10：單次提示（摘要、服務回報整理用），不帶 system / history
 * Claude 失敗時自動改用 Gemini
 */
export async function callAISimple(prompt, maxTokens, temperature) {
  const cfg = checkConfig();
  if (cfg.claudeApiKey) {
    try {
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json",
                   "x-api-key": cfg.claudeApiKey, "anthropic-version": "2023-06-01" },
        body: JSON.stringify({
          model: "claude-haiku-4-5-20251001",
          max_tokens: maxTokens || 500,
          temperature: temperature == null ? 0.3 : temperature,
          messages: [{ role: "user", content: prompt }]
        })
      });
      const r = JSON.parse(await res.text());
      if (r.error) throw new Error(r.error.message);
      return {
        text: (r.content?.[0]?.text || "").trim(),
        inputTokens: r.usage?.input_tokens || 0,
        outputTokens: r.usage?.output_tokens || 0,
        model: "claude-haiku"
      };
    } catch (e) {
      console.log("⚠️ callAISimple Claude 失敗，改用 Gemini：" + e.message);
      if (!cfg.geminiApiKey) throw e;
    }
  }
  const res = await fetch(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=" + cfg.geminiApiKey,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: temperature == null ? 0.3 : temperature,
          maxOutputTokens: maxTokens || 500,
          thinkingConfig: { thinkingBudget: 0 }
        }
      })
    }
  );
  const r = JSON.parse(await res.text());
  if (r.error) throw new Error("Gemini API 錯誤：" + r.error.message);
  const parts = r.candidates?.[0]?.content?.parts || [];
  return {
    text: parts.filter(p => p.text && !p.thought).map(p => p.text).join("").trim(),
    inputTokens: r.usageMetadata?.promptTokenCount || 0,
    outputTokens: r.usageMetadata?.candidatesTokenCount || 0,
    model: "gemini-2.5-flash"
  };
}

export async function callClaude(systemPrompt, conversationHistory, userMessage) {
  const cfg      = checkConfig();
  const messages = [];
  for (const turn of conversationHistory) {
    messages.push({ role: "user",      content: turn.user });
    messages.push({ role: "assistant", content: turn.bot  });
  }
  messages.push({ role: "user", content: userMessage });

  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json",
               "x-api-key": cfg.claudeApiKey, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model: "claude-haiku-4-5-20251001", max_tokens: 2048,
      temperature: 0.7, system: systemPrompt, messages
    })
  });

  const result = JSON.parse(await response.text());
  if (result.error) throw new Error(`Claude API 錯誤：${result.error.message}`);

  const rawText      = (result.content?.[0]?.text || "").trim();
  const usage        = result.usage || {};
  const inputTokens  = usage.input_tokens  || 0;
  const outputTokens = usage.output_tokens || 0;

  return {
    text: rawText || "抱歉，我暫時無法回應，請稍後再試。",
    structured: parseStructuredResponse(rawText),
    inputTokens, outputTokens,
    totalTokens: inputTokens + outputTokens,
    model: "claude-haiku"
  };
}

export async function callGemini(systemPrompt, conversationHistory, userMessage) {
  const cfg      = checkConfig();
  const contents = [];
  for (const turn of conversationHistory) {
    contents.push({ role: "user",  parts: [{ text: turn.user }] });
    contents.push({ role: "model", parts: [{ text: turn.bot  }] });
  }
  const nonce = Math.random().toString(36).substring(2, 8);
  contents.push({ role: "user", parts: [{ text: userMessage + `\n[id:${nonce}]` }] });

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${cfg.geminiApiKey}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemPrompt }] },
        contents,
        generationConfig: { temperature: 0.7, topK: 40, topP: 0.9, maxOutputTokens: 2000, thinkingConfig: { thinkingBudget: 0 } },
        safetySettings: [
          { category: "HARM_CATEGORY_HARASSMENT",        threshold: "BLOCK_MEDIUM_AND_ABOVE" },
          { category: "HARM_CATEGORY_HATE_SPEECH",       threshold: "BLOCK_MEDIUM_AND_ABOVE" },
          { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
          { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_MEDIUM_AND_ABOVE" }
        ]
      })
    }
  );

  const result = JSON.parse(await response.text());
  if (result.error) throw new Error(`Gemini API 錯誤：${result.error.message}`);

  const parts        = result.candidates?.[0]?.content?.parts || [];
  const rawText      = parts.filter(p => p.text && !p.thought).map(p => p.text).join("").trim();
  const usage        = result.usageMetadata || {};
  const inputTokens  = usage.promptTokenCount     || 0;
  const outputTokens = usage.candidatesTokenCount || 0;

  return {
    text: rawText || "抱歉，我暫時無法回應，請稍後再試。",
    structured: parseStructuredResponse(rawText),
    inputTokens, outputTokens,
    totalTokens: inputTokens + outputTokens,
    model: "gemini-2.5-flash"
  };
}

export function parseStructuredResponse(rawText) {
  try {
    let cleaned = rawText
      .replace(/^```json\s*/i, "").replace(/^```\s*/, "").replace(/\s*```$/, "").trim();

    const match = cleaned.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        const s = JSON.parse(match[0]);
        if (!s.steps || !Array.isArray(s.steps)) s.steps = [];
        if (!s.mode) s.mode = s.steps.length > 0 ? "advice" : "chat";
        return s;
      } catch (e) {}
    }

    console.log("⚠️ JSON 完整解析失敗，嘗試截斷救援...");
    const rescued = _rescueTruncatedJson(cleaned);
    if (rescued) {
      console.log("✅ 截斷救援成功：mode=" + rescued.mode);
      return rescued;
    }

    console.log("❌ parseStructuredResponse 完全失敗，原始：" + rawText.substring(0, 200));
    return null;
  } catch (e) {
    console.log("❌ parseStructuredResponse 例外：" + e.message);
    return null;
  }
}

export function _rescueTruncatedJson(str) {
  try {
    const modeMatch = str.match(/"mode"\s*:\s*"(chat|advice)"/);
    if (!modeMatch) return null;

    const get = (key) => {
      const m = str.match(new RegExp('"' + key + '"\\s*:\\s*"([^"]*)"'));
      return m ? m[1] : "";
    };

    const steps = [];
    const stepsArea = str.match(/"steps"\s*:\s*\[([\s\S]*)/);
    if (stepsArea) {
      const matches = [...stepsArea[1].matchAll(/"([^"]{5,})"/g)];
      for (const m of matches) {
        if (m[1].length > 5) steps.push(m[1]);
        if (steps.length >= 3) break;
      }
    }

    const footerMatch = str.match(/"footer"\s*:\s*"([^"]{0,200})/);
    const footer = footerMatch
      ? footerMatch[1].substring(0, 80) + (footerMatch[1].length >= 80 ? "…" : "")
      : "";

    return {
      mode:    modeMatch[1],
      clarify: get("clarify"),
      reply:   get("reply"),
      empathy: get("empathy"),
      reason:  get("reason"),
      steps,
      footer
    };
  } catch (e) {
    console.log("_rescueTruncatedJson 失敗：" + e.message);
    return null;
  }
}
