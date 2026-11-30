// ═══════════════════════════════════════════════════════════════
// 3. 錯誤處理與日誌（GAS §3）＋ notifyAdmin（GAS §23）
// ═══════════════════════════════════════════════════════════════

import { APP_VERSION, ERROR_LEVELS, getConfig } from "./config.js";
import { sql, T } from "./db.js";
import { pushMessage } from "./line.js";

export async function logError(level, functionName, message, details = {}) {
  console.log(`${level} [${functionName}] ${message}`);

  if (level === ERROR_LEVELS.CRITICAL) {
    await notifyAdmin(
      // MIGRATION: Vercel 時區為 UTC，指定 Asia/Taipei 以維持原本顯示的台灣時間
      `🚨 [${APP_VERSION} CRITICAL]\n函式：${functionName}\n訊息：${message}\n時間：${new Date().toLocaleString("zh-TW", { timeZone: "Asia/Taipei" })}`
    );
  }

  try {
    await sql`
      insert into ${T.error_log} ("timestamp", level, function, message, details)
      values (${new Date()}, ${level}, ${functionName}, ${message}, ${JSON.stringify(details)})`;
    // MIGRATION: 原本 trimSheet(sheet, 500) 只保留最近 500 列；依移植規範不再刪除舊紀錄
  } catch (e) {
    console.log("⚠️ 無法寫入 ErrorLog：" + e.message);
  }
}

export async function safeExecute(functionName, fn, defaultReturn = null) {
  try {
    return await fn();
  } catch (e) {
    await logError(ERROR_LEVELS.ERROR, functionName, e.message, { stack: e.stack });
    return defaultReturn;
  }
}

export async function notifyAdmin(message) {
  await safeExecute("notifyAdmin", async () => {
    const cfg = getConfig();
    if (!cfg.adminUserId || !cfg.lineToken) return;
    await pushMessage(cfg.adminUserId, message);
  });
}
