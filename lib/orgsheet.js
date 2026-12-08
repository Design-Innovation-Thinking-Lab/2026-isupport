// ═══════════════════════════════════════════════════════════════
// 機構試算表 → Patients 表（GAS §10 importDuoduoData / previewDuoduoImport 的多機構版）
//
// 一個機構＝一個 LINE 群組（line_groups 表）。小幫手被加入群組時記下群組名稱；
// 管理後台（api/admin.js，網址 /admin）為每個群組設定機構名稱、試算表連結、個案代碼前綴、通知對象。
// 群組有人「報到」或後台按「立即同步」時：下載該群組的試算表（公開連結匯出 xlsx）→ 解析
// → 更新 Patients → 推播開通通知。
//
// 試算表格式集中在 SHEET_FORMAT：依「欄位標題」比對（不依欄位順序），格式改變時只改這裡。
// 找不到必要欄位 → 整批不匯入並回報；找不到選填欄位或出現未使用的欄位 → 照常匯入並列為注意事項。
//
// MIGRATION: GAS 以 SpreadsheetApp.openById(DUODUO_SHEET_ID) 讀取單一朵朵試算表；
//   改為各群組各自的試算表，用公開連結下載 xlsx，不需要 Google API 憑證。
// ═══════════════════════════════════════════════════════════════

import { inflateRawSync } from "node:zlib";
import { ERROR_LEVELS, HEADERS, PCOL, checkConfig, getConfig } from "./config.js";
import { sql, T, values } from "./db.js";
import { logError } from "./log.js";
import { _lineApi, pushMessage } from "./line.js";
import { LINE_UID_RE, _pad2, notifyNewlyAuthorizedCareworkers } from "./careworker.js";

// ═══════════════════════════════════════════════════════════════
// 試算表格式（欄位別名依序比對標題開頭，不分大小寫；第一個別名是顯示用的正式名稱）
// ═══════════════════════════════════════════════════════════════

export const SHEET_FORMAT = {
  DATA_START_IDX: 3,                         // 第 1 列標題、第 2 列說明、第 3 列範例、第 4 列起資料
  SERVICE_RE: /^(BA\d|居家喘息|居家短照)/,   // 服務項目欄（勾 V）
  staff: {
    sheet: "服務員", required: ["name"],
    cols: { name: ["服務員姓名", "姓名"], uid: ["LINE UID"], lineName: ["LINE 名稱"], note: ["備註"] }
  },
  cases: {
    sheet: "個案", required: ["name"],
    cols: {
      name: ["個案姓名"], birth: ["生日"], stage: ["失智程度"], living: ["居住狀況"],
      history: ["其他病史"], family: ["家屬關係"], behavior: ["其他行為描述"],
      arrangement: ["個案其他生活背景", "目前照顧方式"],
      cw1: ["負責服務員 1"], cw2: ["負責服務員 2"], cw3: ["負責服務員 3"]
    }
  },
  schedule: {
    sheet: "服務時段", required: ["name", "day"], optionalSheet: true,
    cols: { name: ["個案姓名"], day: ["星期"], start: ["開始時間", "開始"], end: ["結束時間", "結束"] }
  }
};

export function _cellText(v, kind) {
  if (v === null || v === undefined) return "";
  if (Object.prototype.toString.call(v) === "[object Date]" && !isNaN(v.getTime())) {
    // MIGRATION: xlsx 的日期沒有時區；讀取器把儲存格的「牆上時間」放在 UTC 欄位，
    //   所以改讀 getUTC*（GAS 讀的是試算表時區的本地欄位，結果相同）
    if (kind === "time") return _pad2(v.getUTCHours()) + ":" + _pad2(v.getUTCMinutes());
    return v.getUTCFullYear() + "-" + _pad2(v.getUTCMonth() + 1);
  }
  return String(v).trim();
}

export function _normHeader(h) { return String(h || "").replace(/\s*\n\s*/g, " ").replace(/＊/g, "").trim(); }

export function _isExampleRow(name) { return !name || /^範例/.test(name); }

/** 依 SHEET_FORMAT 找出各欄位的位置；缺必要欄位丟例外，其他問題記在 warnings */
function _columns(src, spec, warnings) {
  const grid = src[spec.sheet];
  if (!grid) {
    if (spec.optionalSheet) { warnings.push("找不到「" + spec.sheet + "」分頁，略過"); return null; }
    throw new Error("找不到「" + spec.sheet + "」分頁");
  }
  const header = (grid[0] || []).map(_normHeader);
  const upper = header.map(h => h.toUpperCase());
  const idx = {}, used = new Set();
  for (const [key, aliases] of Object.entries(spec.cols)) {
    idx[key] = upper.findIndex(h => h && aliases.some(a => h.startsWith(a.toUpperCase())));
    if (idx[key] >= 0) used.add(idx[key]);
    else if (spec.required.includes(key)) throw new Error("「" + spec.sheet + "」分頁找不到「" + aliases[0] + "」欄");
    else warnings.push("「" + spec.sheet + "」分頁找不到「" + aliases[0] + "」欄，這欄不會匯入");
  }
  const services = [];
  header.forEach((h, i) => {
    if (!h || used.has(i)) return;
    if (SHEET_FORMAT.SERVICE_RE.test(h)) services.push({ h, i });
    else warnings.push("「" + spec.sheet + "」分頁有未使用的欄位「" + h + "」");
  });
  const rows = grid.slice(SHEET_FORMAT.DATA_START_IDX);
  const get = (r, key, kind) => idx[key] >= 0 ? _cellText(r[idx[key]], kind) : "";
  return { rows, get, services };
}

/**
 * 純資料解析（不碰資料庫，方便測試）
 * src = { 分頁名稱: 二維陣列 }；checkins = { 群組暱稱: UID }（用來補空白的 UID）
 */
export function parseOrgWorkbook(src, checkins) {
  const warnings = [];
  const matchedByCheckin = [];

  // ── 服務員 ──
  // UID 空白時，用群組報到的暱稱對應（先比 Line 名稱，再比姓名）
  const S = _columns(src, SHEET_FORMAT.staff, warnings);
  const staff = {};
  S.rows.forEach(r => {
    const name = S.get(r, "name");
    if (_isExampleRow(name)) return;
    if (staff[name]) warnings.push("服務員姓名「" + name + "」重複，以最後一列為準");
    let uid = S.get(r, "uid");
    const lineName = S.get(r, "lineName");
    if (uid && !LINE_UID_RE.test(uid)) {
      warnings.push("服務員「" + name + "」的 LINE UID 格式不對（應為 U 開頭共 33 字元）：" + uid);
    }
    if (!LINE_UID_RE.test(uid) && checkins) {
      const key = [lineName, name].find(k => k && checkins[k]);
      if (key) {
        if (checkins[key] === "__DUP__") {
          warnings.push("群組裡有多人暱稱是「" + key + "」，無法自動對應「" + name + "」，請手動填 UID");
        } else {
          uid = checkins[key];
          matchedByCheckin.push(name + " ← 群組暱稱「" + key + "」");
        }
      }
    }
    staff[name] = { uid: LINE_UID_RE.test(uid) ? uid : "", lineName, note: S.get(r, "note") };
  });

  // ── 個案 ──
  const C = _columns(src, SHEET_FORMAT.cases, warnings);
  const cases = [];
  C.rows.forEach(r => {
    const name = C.get(r, "name");
    if (_isExampleRow(name)) return;
    const cwNames = ["cw1", "cw2", "cw3"].map(k => C.get(r, k)).filter(Boolean);
    const cwIds = [], cwMissing = [];
    cwNames.forEach(n => {
      if (!staff[n]) { warnings.push("個案「" + name + "」的負責服務員「" + n + "」不在服務員分頁"); cwMissing.push(n); return; }
      if (!staff[n].uid) { cwMissing.push(n); return; }
      if (cwIds.indexOf(staff[n].uid) < 0) cwIds.push(staff[n].uid);
    });
    cases.push({
      name,
      birth:       C.get(r, "birth"),
      stage:       C.get(r, "stage"),
      living:      C.get(r, "living"),
      history:     C.get(r, "history"),
      family:      C.get(r, "family"),
      behavior:    C.get(r, "behavior"),
      arrangement: C.get(r, "arrangement"),
      cwNames, cwIds, cwMissing,
      services:    C.services.filter(x => /^v$/i.test(_cellText(r[x.i]))).map(x => x.h),
      schedule:    []
    });
  });

  // ── 服務時段 ──
  const P = _columns(src, SHEET_FORMAT.schedule, warnings);
  (P ? P.rows : []).forEach(r => {
    const name = P.get(r, "name");
    if (_isExampleRow(name)) return;
    const target = cases.find(c => c.name === name);
    if (!target) { warnings.push("服務時段的個案「" + name + "」不在個案分頁"); return; }
    const day = P.get(r, "day");
    const start = P.get(r, "start", "time"), end = P.get(r, "end", "time");
    const svc = P.services.filter(x => /^v$/i.test(_cellText(r[x.i]))).map(x => x.h.split(" ")[0]);
    target.schedule.push(day + (start ? " " + start + (end ? "–" + end : "") : "") +
      (svc.length ? "（" + svc.join("、") + "）" : ""));
  });

  // 缺 UID 的服務員（無法開通）
  const staffMissingUid = Object.keys(staff).filter(n => !staff[n].uid);

  return { staff, cases, warnings, staffMissingUid, matchedByCheckin };
}

/** 群組報到記錄 → { 暱稱: UID }（同暱稱不同人標 __DUP__）；有 groupId 時只看該群組 */
export async function loadCheckinMap(groupId) {
  const map = {};
  try {
    (await values(sql`
      select "timestamp", group_id, user_id, display_name from ${T.group_checkins}
      ${groupId ? sql`where group_id = ${groupId}` : sql``} order by id`))
      .forEach(r => {
        const uid = String(r[2]).trim(), name = String(r[3]).trim();
        if (!name || !LINE_UID_RE.test(uid)) return;
        if (map[name] && map[name] !== uid) map[name] = "__DUP__";
        else if (!map[name]) map[name] = uid;
      });
  } catch (e) {}
  return map;
}

/**
 * 【主函式】匯入一個機構的試算表 → Patients 表
 * org = { name: 機構名稱（寫進 source）, prefix: 個案代碼前綴, groupId: 群組 ID（只用該群組的報到暱稱補 UID） }
 * - 以「個案姓名＋代碼前綴」比對：已存在就更新，不存在就新增（代碼 前綴01、前綴02…）
 * - 不覆寫：patient_code、family_user_ids、note、alias、created_at（人工維護的欄位）
 * - careworker_user_ids 以試算表為準；ADMIN_USER_ID 若原本在名單內會保留（方便管理者測試）
 * - 匯入後對新開通的照服員推播通知
 */
export async function importOrgData(src, org) {
  const cfg = checkConfig();
  const parsed = parseOrgWorkbook(src, await loadCheckinMap(org.groupId));
  const codeRe = new RegExp("^" + org.prefix + "(\\d+)$");

  const width = HEADERS.PATIENTS.length;
  let added = 0, updated = 0, rows = [];

  // MIGRATION: LockService → 交易內的 pg_advisory_xact_lock（同一個機構同時間只有一個匯入在跑）；
  //   寫入在同一個交易中（任何一筆失敗整批還原）
  await sql.begin(async tx => {
    await tx`select pg_advisory_xact_lock(hashtext(${"importOrgData:" + org.prefix}))`;
    rows = await values(tx`
      select ${sql(HEADERS.PATIENTS)} from ${T.patients}
      order by created_at asc nulls last, patient_code asc`);

    let maxNo = 0;
    rows.forEach(r => {
      const m = String(r[PCOL.patient_code]).match(codeRe);
      if (m) maxNo = Math.max(maxNo, parseInt(m[1], 10));
    });

    const now = new Date();
    for (const c of parsed.cases) {
      const idx = rows.findIndex(r =>
        String(r[PCOL.patient_name]).trim() === c.name && codeRe.test(String(r[PCOL.patient_code])));
      const row = idx >= 0 ? rows[idx].slice() : new Array(width).fill("");

      if (idx < 0) {
        maxNo++;
        row[PCOL.patient_code] = org.prefix + _pad2(maxNo);
        row[PCOL.patient_name] = c.name;
        row[PCOL.created_at]   = now;
      }

      const keepIds = String(row[PCOL.careworker_user_ids] || "").split(",").map(x => x.trim())
        .filter(id => id && id === cfg.adminUserId);
      const ids = c.cwIds.concat(keepIds.filter(id => c.cwIds.indexOf(id) < 0));

      row[PCOL.source]              = org.name;
      row[PCOL.careworker_user_ids] = ids.join(",");
      row[PCOL.birth_ym]          = c.birth;
      row[PCOL.dementia_stage]    = c.stage;
      row[PCOL.living_situation]  = c.living;
      row[PCOL.medical_history]   = c.history;
      row[PCOL.family_relation]   = c.family;
      row[PCOL.behavior]          = c.behavior;
      row[PCOL.care_arrangement]  = c.arrangement;
      row[PCOL.services]          = c.services.join("、");
      row[PCOL.schedule]          = c.schedule.join("；");
      row[PCOL.careworker_names]  = c.cwNames.map(n => c.cwMissing.indexOf(n) >= 0 ? n + "（未開通）" : n).join("、");
      row[PCOL.updated_at]        = now;

      // MIGRATION: 整列寫回 → 以 patient_code（主鍵）更新；空白的時間欄位寫 null
      const obj = {};
      HEADERS.PATIENTS.forEach((h, i) => { obj[h] = (row[i] === "" && /_at$/.test(h)) ? null : row[i]; });
      if (idx >= 0) {
        await tx`update ${T.patients} set ${sql(obj, HEADERS.PATIENTS)}
                 where patient_code = ${rows[idx][PCOL.patient_code]}`;
        rows[idx] = row;
        updated++;
      } else {
        await tx`insert into ${T.patients} ${sql(obj, HEADERS.PATIENTS)}`;
        rows.push(row);
        added++;
      }
    }
  });

  // 試算表已刪除、但 Patients 還在的個案 → 只提醒，不刪
  const names = parsed.cases.map(c => c.name);
  rows.forEach(r => {
    if (codeRe.test(String(r[PCOL.patient_code])) && names.indexOf(String(r[PCOL.patient_name]).trim()) < 0) {
      parsed.warnings.push("Patients 表的「" + r[PCOL.patient_name] + "」已不在試算表，未刪除，請人工確認");
    }
  });

  // MIGRATION: 取代 onPatientsEdited（onEdit 觸發器）：匯入後一律檢查並推播開通通知
  const notified = await notifyNewlyAuthorizedCareworkers();

  const report =
    org.name + " 資料同步完成\n" +
    "服務員：" + Object.keys(parsed.staff).length + " 位　個案：" + parsed.cases.length + " 位\n" +
    "新增個案：" + added + "　更新個案：" + updated + "\n" +
    "本次推播開通通知：" + notified + " 位\n" +
    (parsed.matchedByCheckin.length
      ? "\n由群組報到自動對應 UID（請核對）：\n・" + parsed.matchedByCheckin.join("\n・") + "\n" : "") +
    (parsed.staffMissingUid.length
      ? "\n尚未填 LINE UID（無法開通）：" + parsed.staffMissingUid.join("、") + "\n" : "") +
    (parsed.warnings.length ? "\n注意事項：\n・" + parsed.warnings.join("\n・") : "");

  console.log(report);
  await logError(ERROR_LEVELS.INFO, "importOrgData", "匯入完成",
    { org: org.name, prefix: org.prefix, added, updated, notified, warnings: parsed.warnings });
  return { ok: true, added, updated, notified, staffCount: Object.keys(parsed.staff).length,
    caseCount: parsed.cases.length, warnings: parsed.warnings, matchedByCheckin: parsed.matchedByCheckin,
    staffMissingUid: parsed.staffMissingUid, report };
}

// ═══════════════════════════════════════════════════════════════
// 下載試算表（公開連結）
// ═══════════════════════════════════════════════════════════════

/** 試算表網址或 ID → ID（格式不對回傳 ""） */
export function sheetIdFromLink(s) {
  s = String(s || "").trim();
  const m = s.match(/\/spreadsheets\/d\/([\w-]{20,})/) || s.match(/^([\w-]{20,})$/);
  return m ? m[1] : "";
}

/** 下載試算表為 xlsx → { 分頁名稱: 二維陣列 }。試算表需設為「知道連結的任何人可以檢視」 */
export async function downloadSheet(sheetId) {
  const res = await fetch("https://docs.google.com/spreadsheets/d/" + sheetId + "/export?format=xlsx");
  const buf = Buffer.from(await res.arrayBuffer());
  if (res.status !== 200 || buf.length < 4 || buf.readUInt32LE(0) !== 0x04034b50) {
    throw new Error("無法下載試算表（HTTP " + res.status + "）：請確認共用設定為「知道連結的任何人」可以檢視");
  }
  return readXlsx(buf);
}

// ═══════════════════════════════════════════════════════════════
// LINE 群組（一個群組＝一個機構）
// ═══════════════════════════════════════════════════════════════

export async function getGroup(groupId) {
  return (await sql`select * from ${T.line_groups} where group_id = ${groupId}`)[0] || null;
}

/** LINE 群組名稱與圖片（失敗回傳 {}） */
export async function _groupSummary(groupId) {
  try {
    const res = await _lineApi("get", "https://api.line.me/v2/bot/group/" + groupId + "/summary");
    if (res.code === 200) return JSON.parse(res.body);
  } catch (e) {}
  return {};
}

/** 被加入群組、或群組裡有人報到時：記錄群組並更新名稱 */
export async function ensureGroup(groupId) {
  const s = await _groupSummary(groupId);
  await sql`
    insert into ${T.line_groups} as g (group_id, group_name, picture_url, joined_at)
    values (${groupId}, ${s.groupName || null}, ${s.pictureUrl || null}, ${new Date()})
    on conflict (group_id) do update set
      group_name  = coalesce(excluded.group_name, g.group_name),
      picture_url = coalesce(excluded.picture_url, g.picture_url),
      left_at     = null`;
}

export async function markGroupLeft(groupId) {
  await sql`update ${T.line_groups} set left_at = ${new Date()} where group_id = ${groupId}`;
}

export function _uidList(s) {
  return String(s || "").split(/[\s,，、]+/).filter(Boolean);
}

/**
 * 重新讀取群組的試算表並更新 Patients。群組尚未設定試算表 → 回傳 null。
 * notify：有錯誤或注意事項時，推播給群組的通知對象（沒設定時給 ADMIN_USER_ID）
 */
export async function syncGroup(groupId, { notify = false } = {}) {
  const g = await getGroup(groupId);
  if (!g || !g.sheet_id || !g.code_prefix) return null;
  const name = g.org_name || g.group_name || g.code_prefix;
  let result;
  try {
    result = await importOrgData(await downloadSheet(g.sheet_id), { name, prefix: g.code_prefix, groupId });
  } catch (e) {
    result = { ok: false, error: e.message, warnings: [], report: name + " 資料同步失敗：" + e.message };
    await logError(ERROR_LEVELS.WARN, "syncGroup", e.message, { groupId });
  }
  await sql`update ${T.line_groups} set last_sync_at = ${new Date()}, last_sync_result = ${result.report}
            where group_id = ${groupId}`;
  if (notify && (!result.ok || result.warnings.length)) {
    const to = _uidList(g.notify_user_ids);
    if (!to.length && getConfig().adminUserId) to.push(getConfig().adminUserId);
    for (const id of to) await pushMessage(id, "⚠️ " + result.report.substring(0, 4800));
  }
  return result;
}

// ═══════════════════════════════════════════════════════════════
// 最小 xlsx 讀取器 → { 分頁名稱: 二維陣列 }，效果等同 getDataRange().getValues()：
// 矩形陣列、空白儲存格為 ""、數字為 Number、日期格式的儲存格為 Date（牆上時間放在 UTC 欄位）。
// ponytail: 不支援 zip64（>4GB）與加密檔；機構試算表遠小於此
// ═══════════════════════════════════════════════════════════════

function _unzip(buf) {
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error("不是有效的 xlsx（zip）檔");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = {};
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nlen);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + csize);
    files[name] = (method === 8 ? inflateRawSync(data) : data).toString("utf8");
    p += 46 + nlen + xlen + clen;
  }
  return files;
}

function _xmlDecode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e) =>
    e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10))
      : { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[e.toLowerCase()]);
}

function _attrs(tag) {
  const a = {};
  for (const m of tag.matchAll(/([\w:]+)="([^"]*)"/g)) a[m[1]] = _xmlDecode(m[2]);
  return a;
}

function _texts(xml) {
  return [...xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, "").matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)]
    .map(m => _xmlDecode(m[1])).join("")
    // xlsx 把 XML 不允許的字元寫成 _xHHHH_（字面的 _x 寫成 _x005F_），還原成原字元
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function _isDateFormat(id, custom) {
  if ((id >= 14 && id <= 22) || (id >= 27 && id <= 36) || (id >= 45 && id <= 47) || (id >= 50 && id <= 58)) return true;
  const code = custom[id];
  return !!code && /[ymdhs]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, ""));
}

/** buf：xlsx 檔的內容（Buffer） */
export function readXlsx(buf) {
  const f = _unzip(buf);
  const shared = [...(f["xl/sharedStrings.xml"] || "").matchAll(/<si>([\s\S]*?)<\/si>/g)].map(m => _texts(m[1]));

  const styles = f["xl/styles.xml"] || "";
  const custom = {};
  for (const m of styles.matchAll(/<numFmt\b[^>]*>/g)) { const a = _attrs(m[0]); custom[+a.numFmtId] = a.formatCode; }
  const xfBlock = (styles.match(/<cellXfs\b[\s\S]*?<\/cellXfs>/) || [""])[0];
  const dateStyle = [...xfBlock.matchAll(/<xf\b[^>]*>/g)].map(m => _isDateFormat(+(_attrs(m[0]).numFmtId || 0), custom));

  const rels = {};
  for (const m of f["xl/_rels/workbook.xml.rels"].matchAll(/<Relationship\b[^>]*>/g)) {
    const a = _attrs(m[0]); rels[a.Id] = a.Target.replace(/^\//, "");
  }
  const out = {};
  for (const m of f["xl/workbook.xml"].matchAll(/<sheet\b[^>]*>/g)) {
    const a = _attrs(m[0]);
    const target = rels[a["r:id"]];
    const xml = f[target.startsWith("xl/") ? target : "xl/" + target] || "";
    const grid = [];
    let maxCol = 0;
    for (const row of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      const r = +_attrs(row[1]).r - 1;
      const cells = [];
      for (const c of (row[2] || "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const ca = _attrs(c[1]), body = c[2] || "";
        const letters = ca.r.match(/[A-Z]+/)[0];
        let ci = 0;
        for (const ch of letters) ci = ci * 26 + ch.charCodeAt(0) - 64;
        const vm = body.match(/<v>([\s\S]*?)<\/v>/);
        const v = vm ? _xmlDecode(vm[1]) : null;
        let val = "";
        if (ca.t === "s") val = v == null ? "" : shared[+v];
        else if (ca.t === "inlineStr") val = _texts(body);
        else if (ca.t === "str" || ca.t === "e") val = v == null ? "" : v;
        else if (ca.t === "b") val = v === "1";
        else if (v != null && v !== "") {
          val = Number(v);
          if (dateStyle[+(ca.s || 0)]) val = new Date(Math.round((val - 25569) * 86400000));
        }
        cells[ci - 1] = val;
        maxCol = Math.max(maxCol, ci);
      }
      grid[r] = cells;
    }
    // 矩形化：去掉尾端空白列，空白補 ""
    let last = grid.length - 1;
    while (last >= 0 && !(grid[last] || []).some(v => v !== "" && v !== undefined)) last--;
    out[a.name] = [];
    for (let i = 0; i <= last; i++) {
      const cells = grid[i] || [];
      out[a.name].push(Array.from({ length: maxCol }, (_, j) => cells[j] === undefined ? "" : cells[j]));
    }
  }
  return out;
}
