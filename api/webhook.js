// ═══════════════════════════════════════════════════════════════
// LINE Webhook（取代 GAS doPost）
// URL：https://<project>.vercel.app/api/webhook
// ═══════════════════════════════════════════════════════════════

import { createHmac, timingSafeEqual } from "node:crypto";
import { ERROR_LEVELS } from "../lib/config.js";
import { logError, safeExecute } from "../lib/log.js";
import { processEvent } from "../lib/bot.js";

// MIGRATION: 新增 x-line-signature 驗證（GAS 版沒有）。簽章不符或未設定 LINE_CHANNEL_SECRET → 401
function verifySignature(rawBody, signature) {
  const secret = process.env.LINE_CHANNEL_SECRET;
  if (!secret || !signature) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  const given = Buffer.from(signature, "base64");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export async function POST(request) {
  const startTime = Date.now();
  const rawBody = Buffer.from(await request.arrayBuffer());
  if (!verifySignature(rawBody, request.headers.get("x-line-signature"))) {
    console.log("⚠️ webhook 簽章驗證失敗");
    return new Response("invalid signature", { status: 401 });
  }

  try {
    const body = JSON.parse(rawBody.toString("utf8"));
    // 與 GAS 相同：依序處理每個事件，全部處理完才回應
    for (const event of body.events) {
      await safeExecute("processEvent", () => processEvent(event, startTime));
    }
  } catch (err) {
    await logError(ERROR_LEVELS.ERROR, "doPost", err.message, { stack: err.stack });
  }
  return Response.json({ status: "ok" });
}

export function GET() {
  return new Response("失智照顧小幫手 webhook OK");
}
