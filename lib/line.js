// ═══════════════════════════════════════════════════════════════
// LINE Messaging API（GAS §17 _lineApi／選單套用、§16 getLineDisplayName、§23 訊息回覆）
// 不使用 LINE SDK，沿用 GAS 的 raw HTTP 呼叫。
// MIGRATION: UrlFetchApp.fetch(..., { muteHttpExceptions: true }) → fetch()；
//   fetch 本來就不會因 HTTP 4xx/5xx 丟例外，行為相同（網路錯誤仍會丟例外，與 GAS 相同）。
// ═══════════════════════════════════════════════════════════════

import { checkConfig } from "./config.js";
import { kvGet, kvPut } from "./db.js";

export async function _lineApi(method, url, payload, contentType) {
  const cfg = checkConfig();
  const opt = {
    method,
    headers: { "Authorization": `Bearer ${cfg.lineToken}` }
  };
  if (payload !== undefined) {
    opt.headers["Content-Type"] = contentType || "application/json";
    opt.body = contentType ? payload : JSON.stringify(payload);
  }
  const res = await fetch(url, opt);
  const code = res.status;
  const body = await res.text();
  if (code >= 300) console.log(`⚠️ LINE API ${method} ${url} → ${code} ${body}`);
  return { code, body };
}

// MIGRATION: RICHMENU_CW_ID 由指令碼屬性改存 kv（由 scripts/setup-rich-menus.js 寫入）
export async function linkCareworkerRichMenu(userId) {
  const id = await kvGet("RICHMENU_CW_ID");
  if (!id) return false;
  return (await _lineApi("post", `https://api.line.me/v2/bot/user/${userId}/richmenu/${id}`)).code < 300;
}

/** 取消個別選單 → 回到預設選單（家屬／照服員兩格） */
export async function unlinkUserRichMenu(userId) {
  return (await _lineApi("delete", `https://api.line.me/v2/bot/user/${userId}/richmenu`)).code < 300;
}

export async function getLineDisplayName(userId) {
  const key   = "dispname_" + userId;
  const c     = await kvGet(key);
  if (c) return c;
  try {
    const cfg = checkConfig();
    const res = await fetch("https://api.line.me/v2/bot/profile/" + userId, {
      headers: { "Authorization": "Bearer " + cfg.lineToken }
    });
    if (res.status === 200) {
      const name = JSON.parse(await res.text()).displayName || "";
      if (name) await kvPut(key, name, 21600);
      return name;
    }
  } catch (e) {}
  return "";
}

// ═══════════════════════════════════════════════════════════════
// 23. LINE 訊息回覆
// ═══════════════════════════════════════════════════════════════

/** Quick Reply postback 按鈕（label 上限 20 字） */
export function _qrPostback(label, data, displayText) {
  return {
    type: "action",
    action: {
      type: "postback",
      label: String(label).substring(0, 20),
      displayText: displayText || label,
      data
    }
  };
}

export async function replyMessages(replyToken, messages) {
  const cfg = checkConfig();
  const safe = messages.slice(0, 5).map(m =>
    m.type === "text" && m.text.length > 4900 ? { ...m, text: m.text.substring(0, 4900) + "…" } : m);
  await fetch("https://api.line.me/v2/bot/message/reply", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${cfg.lineToken}` },
    body: JSON.stringify({ replyToken, messages: safe })
  });
}

export async function replySimple(replyToken, text) {
  await replyMessages(replyToken, [{ type: "text", text }]);
}

export async function pushMessages(userId, messages) {
  const cfg = checkConfig();
  await fetch("https://api.line.me/v2/bot/message/push", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${cfg.lineToken}` },
    body: JSON.stringify({ to: userId, messages: messages.slice(0, 5) })
  });
}

export async function pushMessage(userId, message) {
  await pushMessages(userId, [{ type: "text", text: message }]);
}

/** structured 回應 → 純文字（存問題集用） */
export function _structuredToPlain(s) {
  if (!s) return "";
  if (s.clarify) return s.clarify;
  if (s.mode === "chat") return [s.reply || s.empathy || "", s.footer || ""].filter(Boolean).join("\n");
  return [s.empathy, s.reason,
    (s.steps || []).map((x, i) => (i + 1) + ". " + x).join("\n"),
    s.footer].filter(Boolean).join("\n");
}

export async function replyToUser(replyToken, message, structured, tailNote) {
  let messages = [];

  if (structured) {
    const mode = structured.mode || "advice";

    if (structured.clarify) {
      messages.push({ type: "text", text: structured.clarify });

    } else if (mode === "chat") {
      const text = structured.reply || structured.empathy || "";
      if (text) messages.push({ type: "text",
        text: text + (structured.footer ? "\n\n" + structured.footer : "") });

    } else {
      const parts = [];
      if (structured.empathy) parts.push(structured.empathy);
      if (structured.reason)  parts.push(structured.reason);
      if (parts.length > 0) messages.push({ type: "text", text: parts.join("\n\n") });

      if (structured.steps && structured.steps.length > 0) {
        const headers = ["試試這幾個做法：", "幾個可以試的方向：", "可以從這裡開始試：", "這幾個方法可以試試：", null];
        const header  = headers[Math.floor(Math.random() * headers.length)];
        const body    = structured.steps.map((s, i) => `${i + 1}. ${s}`).join("\n\n");
        messages.push({ type: "text",
          text: (header ? header + "\n\n" : "") + body
            + (structured.footer ? "\n\n" + structured.footer : "") });
      } else if (structured.footer) {
        if (messages.length > 0) messages[0].text += "\n\n" + structured.footer;
        else messages.push({ type: "text", text: structured.footer });
      }
    }
  } else {
    console.log("⚠️ replyToUser fallback mode，原始訊息長度：" + message.length);
    messages.push({ type: "text", text: "抱歉，我剛才的回應遇到了問題。可以再說一次嗎？或者換個方式問我 🙏" });
  }

  // v5.10：附註（照服員提問對象）接在最後一則
  if (tailNote && messages.length > 0) {
    messages[messages.length - 1].text += "\n\n" + tailNote;
  }

  await replyMessages(replyToken, messages);
}

export function cleanForLine(text) {
  return text
    .replace(/```[\s\S]*?```/g, "")
    .replace(/\*\*(.*?)\*\*/g, "$1").replace(/\*(.*?)\*/g, "$1")
    .replace(/#{1,6}\s/g, "").replace(/^[-•]\s/gm, "・")
    .replace(/`(.*?)`/g, "$1").replace(/\n{3,}/g, "\n\n").trim();
}

export function buildTextMessage(text) {
  const clean = cleanForLine(text);
  return { type: "text", text: clean.length > 4900 ? clean.substring(0, 4900) + "..." : clean };
}
