// 對 Patients 表中「新出現」的照服員 UID 推播開通通知
// MIGRATION: 取代 GAS 的 onPatientsEdited（試算表 onEdit 觸發器）。
//   在資料庫直接編輯 careworker_user_ids 後執行本腳本；每日 cron（health-check）也會執行一次。
//   node --env-file=.env.local scripts/notify-authorized-careworkers.js
import { sql } from "../lib/db.js";
import { notifyNewlyAuthorizedCareworkers } from "../lib/careworker.js";

try {
  const n = await notifyNewlyAuthorizedCareworkers();
  console.log(`✅ 本次推播開通通知：${n} 位`);
} finally {
  await sql.end();
}
