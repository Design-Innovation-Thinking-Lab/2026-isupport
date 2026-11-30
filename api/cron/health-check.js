// Vercel Cron：每天一次執行 healthCheck（GAS 原為每 6 小時；Hobby 方案只允許每日排程）
// MIGRATION: 另呼叫 notifyNewlyAuthorizedCareworkers，取代 GAS 的 Patients onEdit 觸發器
//   （在資料庫直接填入照服員 UID 後，最晚隔天會收到開通通知；要立即通知請執行
//    scripts/notify-authorized-careworkers.js）
import { healthCheck } from "../../lib/bot.js";
import { notifyNewlyAuthorizedCareworkers } from "../../lib/careworker.js";
import { ERROR_LEVELS } from "../../lib/config.js";
import { logError } from "../../lib/log.js";

export async function GET(request) {
  if (request.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}` || !process.env.CRON_SECRET) {
    return new Response("unauthorized", { status: 401 });
  }
  const result = await healthCheck();
  let notified = 0;
  try {
    notified = await notifyNewlyAuthorizedCareworkers();
  } catch (e) {
    await logError(ERROR_LEVELS.WARN, "onPatientsEdited", e.message, {});
  }
  return Response.json({ ...result, notified });
}
