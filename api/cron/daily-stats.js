// Vercel Cron：每天 17:00 UTC（= 01:00 台北）執行 writeDailyStats（取代 GAS 時間觸發器）
import { writeDailyStats } from "../../lib/bot.js";

export async function GET(request) {
  if (request.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}` || !process.env.CRON_SECRET) {
    return new Response("unauthorized", { status: 401 });
  }
  await writeDailyStats();
  return Response.json({ ok: true });
}
