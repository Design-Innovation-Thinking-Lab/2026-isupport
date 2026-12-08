// ═══════════════════════════════════════════════════════════════
// 機構管理後台：https://<project>.vercel.app/admin（vercel.json 把 /admin 轉到這裡）
//   GET  → 管理頁面（HTML）
//   POST → JSON 操作：login、logout、list、save、sync
// 一個 LINE 群組＝一個機構。小幫手被加入群組後，群組會出現在列表；管理者為群組設定
// 機構名稱、試算表連結、個案代碼前綴、通知對象。群組有人「報到」時自動同步該試算表。
//
// 登入：環境變數 ADMIN_PASSWORD（共用密碼）。登入後發 HttpOnly cookie（12 小時，以密碼簽章；
//   改密碼即讓所有登入失效）。只接受 application/json 的 POST，cookie 為 SameSite=Strict，防止跨站請求。
// ponytail: 登入沒有次數限制，ADMIN_PASSWORD 請用 16 字以上的亂數；要防暴力破解再加 kv 計數
// ═══════════════════════════════════════════════════════════════

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { sql, T } from "../lib/db.js";
import { LINE_UID_RE } from "../lib/careworker.js";
import { _groupSummary, _uidList, downloadSheet, getGroup, loadCheckinMap, parseOrgWorkbook,
         sheetIdFromLink, syncGroup } from "../lib/orgsheet.js";

const COOKIE = "isupport_admin";
const TTL = 12 * 3600;

const json = (obj, status = 200, headers = {}) => Response.json(obj, { status, headers: { "cache-control": "no-store", ...headers } });
const sign = exp => createHmac("sha256", process.env.ADMIN_PASSWORD).update("isupport-admin:" + exp).digest("base64url");
const cookie = (value, maxAge) => `${COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`;

function samePassword(given) {
  const h = s => createHash("sha256").update(String(s ?? "")).digest();
  return timingSafeEqual(h(given), h(process.env.ADMIN_PASSWORD));
}

function isLoggedIn(request) {
  const m = (request.headers.get("cookie") || "").match(new RegExp("(?:^|;\\s*)" + COOKIE + "=(\\d+)\\.([\\w-]+)"));
  if (!m || +m[1] < Date.now() / 1000) return false;
  const a = Buffer.from(m[2]), b = Buffer.from(sign(m[1]));
  return a.length === b.length && timingSafeEqual(a, b);
}

export function GET() {
  return new Response(PAGE, { headers: {
    "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
    "x-content-type-options": "nosniff", "referrer-policy": "no-referrer"
  } });
}

export async function POST(request) {
  if (!process.env.ADMIN_PASSWORD) return json({ error: "尚未設定環境變數 ADMIN_PASSWORD" }, 503);
  if (!(request.headers.get("content-type") || "").startsWith("application/json")) return json({ error: "格式錯誤" }, 415);
  let body;
  try { body = await request.json(); } catch (e) { return json({ error: "格式錯誤" }, 400); }

  if (body.action === "login") {
    if (!samePassword(body.password)) return json({ error: "密碼錯誤" }, 401);
    const exp = Math.floor(Date.now() / 1000) + TTL;
    return json({ ok: true }, 200, { "set-cookie": cookie(exp + "." + sign(exp), TTL) });
  }
  if (!isLoggedIn(request)) return json({ error: "請先登入" }, 401);

  switch (body.action) {
    case "logout": return json({ ok: true }, 200, { "set-cookie": cookie("", 0) });
    case "list":   return json({ groups: await listGroups() });
    case "save":   return await save(body);
    case "sync": {
      const r = await syncGroup(String(body.groupId || ""));
      return r ? json(r) : json({ error: "這個群組尚未設定試算表" }, 400);
    }
  }
  return json({ error: "未知的操作" }, 400);
}

/** 所有群組（含已離開的）；順便更新改過名的群組名稱 */
async function listGroups() {
  const groups = await sql`
    select g.*, (select count(*)::int from ${T.patients} p
                 where g.code_prefix is not null and p.patient_code ~ ('^' || g.code_prefix || '[0-9]+$')) as patient_count
    from ${T.line_groups} g
    order by g.left_at nulls first, g.joined_at desc`;
  await Promise.all(groups.filter(g => !g.left_at).map(async g => {
    const s = await _groupSummary(g.group_id);
    if (s.groupName && s.groupName !== g.group_name) {
      g.group_name = s.groupName;
      await sql`update ${T.line_groups} set group_name = ${s.groupName} where group_id = ${g.group_id}`;
    }
  }));
  return groups;
}

/** 儲存群組設定：先檢查欄位與試算表（下載並解析，不寫入 patients），全部通過才儲存 */
async function save(b) {
  const groupId = String(b.groupId || "");
  const g = await getGroup(groupId);
  if (!g) return json({ error: "找不到這個群組" }, 404);

  const orgName = String(b.orgName || "").trim().substring(0, 50) || g.group_name || "";
  const sheetId = sheetIdFromLink(b.sheetLink);
  const prefix  = String(b.prefix || "").trim().toUpperCase();
  const notify  = _uidList(b.notifyIds);

  if (!orgName) return json({ error: "請填機構名稱" }, 400);
  if (!sheetId) return json({ error: "試算表連結格式不對，請貼上 Google 試算表的網址" }, 400);
  if (!/^[A-Z]{1,4}$/.test(prefix)) return json({ error: "個案代碼前綴請用 1–4 個英文字母，例如 DD" }, 400);
  const bad = notify.filter(id => !LINE_UID_RE.test(id));
  if (bad.length) return json({ error: "通知對象的 LINE UID 格式不對（U 開頭共 33 字元）：" + bad.join("、") }, 400);

  const taken = await sql`select group_name from ${T.line_groups} where code_prefix = ${prefix} and group_id <> ${groupId}`;
  if (taken.length) return json({ error: "前綴 " + prefix + " 已被「" + (taken[0].group_name || "其他群組") + "」使用" }, 400);
  if (g.code_prefix && g.code_prefix !== prefix) {
    const used = await sql`select 1 from ${T.patients} where patient_code ~ ${"^" + g.code_prefix + "[0-9]+$"} limit 1`;
    if (used.length) return json({ error: "已有個案使用 " + g.code_prefix + " 代碼，前綴不能修改" }, 400);
  }

  let parsed;
  try {
    parsed = parseOrgWorkbook(await downloadSheet(sheetId), await loadCheckinMap(groupId));
  } catch (e) {
    return json({ error: e.message }, 400);
  }

  await sql`update ${T.line_groups}
            set org_name = ${orgName}, sheet_id = ${sheetId}, code_prefix = ${prefix},
                notify_user_ids = ${notify.join(",")}
            where group_id = ${groupId}`;
  return json({ ok: true, check: { staff: Object.keys(parsed.staff).length, cases: parsed.cases.length,
    staffMissingUid: parsed.staffMissingUid, warnings: parsed.warnings } });
}

// ── 管理頁面（群組名稱等資料一律用 textContent／value 放入，不組 HTML）──
const PAGE = `<!doctype html>
<html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>失智症小幫手｜機構管理</title>
<style>
  body { font-family: -apple-system, "PingFang TC", "Noto Sans TC", sans-serif; margin: 0; background: #f6f7f9; color: #1f2933; }
  header { display: flex; justify-content: space-between; align-items: center; padding: 14px 24px; background: #fff; border-bottom: 1px solid #e3e6ea; }
  h1 { font-size: 18px; margin: 0; }
  main { max-width: 860px; margin: 24px auto; padding: 0 16px; }
  .hint { color: #52606d; font-size: 14px; line-height: 1.6; }
  .card { background: #fff; border: 1px solid #e3e6ea; border-radius: 10px; padding: 16px 20px; margin-bottom: 16px; }
  .head { display: flex; align-items: center; gap: 10px; }
  h2 { font-size: 17px; margin: 0; }
  .status { font-size: 12px; padding: 2px 8px; border-radius: 10px; }
  .ok { background: #e3f9e5; color: #207227; } .todo { background: #fff3c4; color: #8d6b00; } .left { background: #eceff1; color: #616e7c; }
  .gid, .last { font-size: 12px; color: #7b8794; margin: 4px 0 10px; word-break: break-all; }
  label { display: block; font-size: 13px; color: #3e4c59; margin: 10px 0 0; }
  input { display: block; width: 100%; box-sizing: border-box; margin-top: 4px; padding: 7px 9px; font-size: 14px; border: 1px solid #cbd2d9; border-radius: 6px; }
  .actions { margin-top: 14px; display: flex; gap: 8px; }
  button { padding: 7px 14px; font-size: 14px; border-radius: 6px; border: 1px solid #2f6fde; background: #2f6fde; color: #fff; cursor: pointer; }
  button.sync, #logout { background: #fff; color: #2f6fde; }
  button:disabled { opacity: .5; cursor: wait; }
  pre.result { white-space: pre-wrap; font-size: 13px; background: #f5f7fa; border-radius: 6px; padding: 10px; margin: 12px 0 0; }
  pre.result:empty { display: none; }
  #login { background: #fff; border: 1px solid #e3e6ea; border-radius: 10px; padding: 20px; max-width: 360px; }
  .err { color: #c62828; font-size: 13px; }
</style></head>
<body>
<header><h1>失智症小幫手｜機構管理</h1><button id="logout" hidden>登出</button></header>
<main>
  <form id="login" hidden>
    <label>管理密碼<input type="password" name="password" autocomplete="current-password" required></label>
    <div class="actions"><button>登入</button></div>
    <p class="err"></p>
  </form>
  <section id="app" hidden>
    <p class="hint">小幫手被加入 LINE 群組後，群組會出現在這裡（一個群組＝一個機構）。為群組設定機構試算表後，群組裡有人輸入「報到」，小幫手就會讀取該試算表並開通名單上的照服員。<br>試算表的共用設定需為「知道連結的任何人」可以檢視。</p>
    <div id="groups"></div>
  </section>
</main>
<template id="card">
  <article class="card">
    <div class="head"><h2 class="gname"></h2><span class="status"></span></div>
    <p class="gid"></p>
    <label>機構名稱<input name="orgName" maxlength="50"></label>
    <label>機構試算表連結<input name="sheetLink" placeholder="https://docs.google.com/spreadsheets/d/…"></label>
    <label>個案代碼前綴（1–4 個英文字母；有個案後不能修改）<input name="prefix" maxlength="4" placeholder="例如 DD"></label>
    <label>同步有問題時通知的 LINE UID（可多個，逗號分隔；空白時通知系統管理者）<input name="notifyIds"></label>
    <div class="actions"><button class="save">儲存並檢查</button><button class="sync">立即同步</button></div>
    <pre class="result"></pre>
    <p class="last"></p>
  </article>
</template>
<script>
const $ = s => document.querySelector(s);
function show(loggedIn) { $("#login").hidden = loggedIn; $("#app").hidden = !loggedIn; $("#logout").hidden = !loggedIn; }
async function api(action, data) {
  const res = await fetch("/api/admin", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(Object.assign({ action: action }, data || {})) });
  const body = await res.json().catch(() => ({ error: "伺服器錯誤（HTTP " + res.status + "）" }));
  if (res.status === 401 && action !== "login") show(false);
  if (!res.ok) throw new Error(body.error || "HTTP " + res.status);
  return body;
}
const fmt = t => t ? new Date(t).toLocaleString("zh-TW", { hour12: false }) : "—";
function setStatus(el, cls, text) { el.className = "status " + cls; el.textContent = text; }

const load = async () => {
  const groups = (await api("list")).groups;
  show(true);
  const box = $("#groups");
  box.replaceChildren();
  if (!groups.length) {
    const p = document.createElement("p");
    p.className = "hint";
    p.textContent = "小幫手還沒有被加入任何群組。把小幫手加入機構的 LINE 群組後，重新整理這一頁。";
    box.append(p);
  }
  for (const g of groups) {
    const el = $("#card").content.firstElementChild.cloneNode(true);
    const q = s => el.querySelector(s);
    const out = q(".result");
    q(".gname").textContent = g.group_name || "（讀不到群組名稱）";
    setStatus(q(".status"), g.left_at ? "left" : g.sheet_id ? "ok" : "todo",
      g.left_at ? "小幫手已離開群組" : g.sheet_id ? "已設定" : "尚未設定");
    q(".gid").textContent = "群組 ID：" + g.group_id + (g.patient_count ? "　個案 " + g.patient_count + " 位" : "");
    q("[name=orgName]").value = g.org_name || g.group_name || "";
    q("[name=sheetLink]").value = g.sheet_id ? "https://docs.google.com/spreadsheets/d/" + g.sheet_id + "/edit" : "";
    q("[name=prefix]").value = g.code_prefix || "";
    q("[name=notifyIds]").value = g.notify_user_ids || "";
    q(".last").textContent = "上次同步：" + fmt(g.last_sync_at);
    out.textContent = g.last_sync_result || "";

    const run = async (btn, fn) => {
      btn.disabled = true; out.textContent = "處理中…";
      try { out.textContent = await fn(); } catch (e) { out.textContent = "❌ " + e.message; }
      btn.disabled = false;
    };
    q(".save").onclick = () => run(q(".save"), async () => {
      const r = await api("save", { groupId: g.group_id, orgName: q("[name=orgName]").value,
        sheetLink: q("[name=sheetLink]").value, prefix: q("[name=prefix]").value, notifyIds: q("[name=notifyIds]").value });
      setStatus(q(".status"), "ok", "已設定");
      const c = r.check;
      return "✅ 已儲存。試算表讀到服務員 " + c.staff + " 位、個案 " + c.cases + " 位" +
        (c.staffMissingUid.length ? "\\n尚未填 LINE UID：" + c.staffMissingUid.join("、") : "") +
        (c.warnings.length ? "\\n注意事項：\\n・" + c.warnings.join("\\n・") : "") +
        "\\n\\n按「立即同步」寫入個案資料，或等群組有人報到時自動同步。";
    });
    q(".sync").onclick = () => run(q(".sync"), async () => {
      const r = await api("sync", { groupId: g.group_id });
      q(".last").textContent = "上次同步：" + fmt(new Date());
      return (r.ok ? "✅ " : "❌ ") + r.report;
    });
    box.append(el);
  }
};

$("#login").onsubmit = async e => {
  e.preventDefault();
  const err = $("#login .err");
  err.textContent = "";
  try { await api("login", { password: e.target.password.value }); e.target.reset(); await load(); }
  catch (x) { err.textContent = x.message; }
};
$("#logout").onclick = async () => { await api("logout").catch(() => {}); show(false); };
load().catch(() => show(false));
</script>
</body></html>`;
