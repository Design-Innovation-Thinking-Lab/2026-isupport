// ═══════════════════════════════════════════════════════════════
// 朵朵居家服務資料匯入 → Patients 表（GAS §10 importDuoduoData / previewDuoduoImport）
//
// 用法：
//   1. 朵朵試算表 → 檔案 → 下載 → Microsoft Excel (.xlsx)
//      （設定了 DUODUO_SHEET_ID 時，本腳本會印出下載網址）
//   2. node --env-file=.env.local scripts/import-duoduo.js 朵朵.xlsx            # 匯入並推播開通通知
//      node --env-file=.env.local scripts/import-duoduo.js 朵朵.xlsx --preview  # 只讀不寫
//
// MIGRATION: GAS 以 SpreadsheetApp.openById(DUODUO_SHEET_ID) 讀取；移植後改讀匯出的 .xlsx，
//   不需要 Google API 憑證。xlsx 用下方的小型讀取器（node:zlib + 正規表示式）解析，不加相依套件：
//   只需要儲存格的值與「是否為日期格式」，與 db/import_sheets.py 只用標準函式庫的做法一致。
// ═══════════════════════════════════════════════════════════════

import { readFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { pathToFileURL } from "node:url";
import { ERROR_LEVELS, HEADERS, PCOL, checkConfig } from "../lib/config.js";
import { sql, T, values } from "../lib/db.js";
import { logError } from "../lib/log.js";
import { LINE_UID_RE, _pad2, notifyNewlyAuthorizedCareworkers } from "../lib/careworker.js";

// ═══════════════════════════════════════════════════════════════
// 10. v5.10 朵朵居家服務資料匯入
//     來源：「前置設定＿朵朵居家服務＿服務員與個案資料」試算表
//     分頁：服務員 / 個案 / 服務時段（第 1 列表頭、第 2 列說明、第 3 列範例、第 4 列起資料）
// ═══════════════════════════════════════════════════════════════

export const DUODUO = {
  SOURCE_LABEL:   "朵朵",
  CODE_PREFIX:    "DD",
  DATA_START_IDX: 3,               // 0 起算：第 4 列
  SHEET_STAFF:    "服務員",
  SHEET_CASES:    "個案",
  SHEET_SCHEDULE: "服務時段"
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

/**
 * 純資料解析（不碰資料庫，方便測試）
 * 傳入三個分頁的二維陣列，回傳整理好的服務員與個案
 */
export function parseDuoduoWorkbook(staffValues, caseValues, scheduleValues, checkins) {
  const warnings = [];
  const matchedByCheckin = [];

  // ── 服務員 ──
  // UID 空白時，用群組報到的暱稱對應（先比 Line 名稱，再比姓名）
  const staff = {};
  (staffValues || []).slice(DUODUO.DATA_START_IDX).forEach(r => {
    const name = _cellText(r[0]);
    if (_isExampleRow(name)) return;
    let uid = _cellText(r[1]);
    const lineName = _cellText(r[2]);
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
    staff[name] = { uid: LINE_UID_RE.test(uid) ? uid : "", lineName, note: _cellText(r[3]) };
  });

  // ── 個案 ──
  const header = (caseValues && caseValues[0] || []).map(_normHeader);
  const col = key => header.findIndex(h => h.indexOf(key) === 0);
  const C = {
    name: col("個案姓名"), birth: col("生日"), stage: col("失智程度"), living: col("居住狀況"),
    history: col("其他病史"), family: col("家屬關係"), behavior: col("其他行為描述"),
    arrangement: col("目前照顧方式"),
    cw: [col("負責服務員 1"), col("負責服務員 2"), col("負責服務員 3")]
  };
  if (C.name < 0) throw new Error("「個案」分頁找不到「個案姓名」欄");
  const serviceCols = header
    .map((h, i) => ({ h, i }))
    .filter(x => /^(BA\d|居家喘息|居家短照)/.test(x.h));

  const cases = [];
  (caseValues || []).slice(DUODUO.DATA_START_IDX).forEach(r => {
    const name = _cellText(r[C.name]);
    if (_isExampleRow(name)) return;
    const get = idx => idx >= 0 ? _cellText(r[idx]) : "";
    const cwNames = C.cw.map(get).filter(Boolean);
    const cwIds = [], cwMissing = [];
    cwNames.forEach(n => {
      if (!staff[n]) { warnings.push("個案「" + name + "」的負責服務員「" + n + "」不在服務員分頁"); cwMissing.push(n); return; }
      if (!staff[n].uid) { cwMissing.push(n); return; }
      if (cwIds.indexOf(staff[n].uid) < 0) cwIds.push(staff[n].uid);
    });
    cases.push({
      name,
      birth:       get(C.birth),
      stage:       get(C.stage),
      living:      get(C.living),
      history:     get(C.history),
      family:      get(C.family),
      behavior:    get(C.behavior),
      arrangement: get(C.arrangement),
      cwNames, cwIds, cwMissing,
      services:    serviceCols.filter(x => /^v$/i.test(_cellText(r[x.i]))).map(x => x.h),
      schedule:    []
    });
  });

  // ── 服務時段 ──
  const sHeader = (scheduleValues && scheduleValues[0] || []).map(_normHeader);
  const sServiceCols = sHeader.map((h, i) => ({ h, i })).filter(x => /^BA\d/.test(x.h));
  (scheduleValues || []).slice(DUODUO.DATA_START_IDX).forEach(r => {
    const name = _cellText(r[0]);
    if (_isExampleRow(name)) return;
    const target = cases.find(c => c.name === name);
    if (!target) { warnings.push("服務時段的個案「" + name + "」不在個案分頁"); return; }
    const day = _cellText(r[1]);
    const start = _cellText(r[2], "time"), end = _cellText(r[3], "time");
    const svc = sServiceCols.filter(x => /^v$/i.test(_cellText(r[x.i]))).map(x => x.h.split(" ")[0]);
    target.schedule.push(day + (start ? " " + start + (end ? "–" + end : "") : "") +
      (svc.length ? "（" + svc.join("、") + "）" : ""));
  });

  // 缺 UID 的服務員（無法開通）
  const staffMissingUid = Object.keys(staff).filter(n => !staff[n].uid);

  return { staff, cases, warnings, staffMissingUid, matchedByCheckin };
}

/** 群組報到記錄 → { 暱稱: UID }（同暱稱不同人標 __DUP__） */
export async function _loadCheckinMap() {
  const map = {};
  try {
    (await values(sql`
      select "timestamp", group_id, user_id, display_name from ${T.group_checkins} order by id`))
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
 * 【主函式】匯入朵朵資料 → Patients 表
 * - 以「個案姓名＋來源=朵朵」比對：已存在就更新，不存在就新增（代碼 DD01、DD02…）
 * - 不覆寫：patient_code、family_user_ids、note、alias、created_at（人工維護的欄位）
 * - careworker_user_ids 以 Excel 為準；ADMIN_USER_ID 若原本在名單內會保留（方便管理者測試）
 * - 匯入後對新開通的照服員推播通知
 * MIGRATION: src = { 分頁名稱: 二維陣列 }（由 readXlsx 讀出），取代 SpreadsheetApp.openById(DUODUO_SHEET_ID)。
 */
export async function importDuoduoData(src) {
  const cfg = checkConfig();

  const valuesOf = name => src[name] || [];
  const parsed = parseDuoduoWorkbook(
    valuesOf(DUODUO.SHEET_STAFF), valuesOf(DUODUO.SHEET_CASES), valuesOf(DUODUO.SHEET_SCHEDULE),
    await _loadCheckinMap());

  const width = HEADERS.PATIENTS.length;
  let added = 0, updated = 0, rows = [];

  // MIGRATION: LockService → 交易內的 pg_advisory_xact_lock，同時間只有一個匯入在跑；
  //   寫入在同一個交易中（任何一筆失敗整批還原）
  await sql.begin(async tx => {
    await tx`select pg_advisory_xact_lock(hashtext('importDuoduoData'))`;
    rows = await values(tx`
      select ${sql(HEADERS.PATIENTS)} from ${T.patients}
      order by created_at asc nulls last, patient_code asc`);

    // 下一個 DD 代碼
    let maxNo = 0;
    rows.forEach(r => {
      const m = String(r[PCOL.patient_code]).match(new RegExp("^" + DUODUO.CODE_PREFIX + "(\\d+)$"));
      if (m) maxNo = Math.max(maxNo, parseInt(m[1], 10));
    });

    const now = new Date();
    for (const c of parsed.cases) {
      const idx = rows.findIndex(r =>
        String(r[PCOL.patient_name]).trim() === c.name &&
        String(r[PCOL.source]).trim() === DUODUO.SOURCE_LABEL);
      const row = idx >= 0 ? rows[idx].slice() : new Array(width).fill("");

      if (idx < 0) {
        maxNo++;
        row[PCOL.patient_code] = DUODUO.CODE_PREFIX + _pad2(maxNo);
        row[PCOL.patient_name] = c.name;
        row[PCOL.created_at]   = now;
        row[PCOL.source]       = DUODUO.SOURCE_LABEL;
      }

      const keepIds = String(row[PCOL.careworker_user_ids] || "").split(",").map(x => x.trim())
        .filter(id => id && id === cfg.adminUserId);
      const ids = c.cwIds.concat(keepIds.filter(id => c.cwIds.indexOf(id) < 0));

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

  // Excel 已刪除、但 Patients 還在的朵朵個案 → 只提醒，不刪
  const names = parsed.cases.map(c => c.name);
  rows.forEach(r => {
    if (String(r[PCOL.source]).trim() === DUODUO.SOURCE_LABEL &&
        names.indexOf(String(r[PCOL.patient_name]).trim()) < 0) {
      parsed.warnings.push("Patients 表的「" + r[PCOL.patient_name] + "」已不在朵朵試算表，未刪除，請人工確認");
    }
  });

  // MIGRATION: 取代 onPatientsEdited（onEdit 觸發器）：匯入後一律檢查並推播開通通知
  const notified = await notifyNewlyAuthorizedCareworkers();

  const report =
    "朵朵資料匯入完成\n" +
    "新增個案：" + added + "　更新個案：" + updated + "\n" +
    "本次推播開通通知：" + notified + " 位\n" +
    (parsed.matchedByCheckin.length
      ? "\n由群組報到自動對應 UID（請核對）：\n・" + parsed.matchedByCheckin.join("\n・") + "\n" : "") +
    (parsed.staffMissingUid.length
      ? "\n尚未填 LINE UID（無法開通）：" + parsed.staffMissingUid.join("、") + "\n" : "") +
    (parsed.warnings.length ? "\n注意事項：\n・" + parsed.warnings.join("\n・") : "");

  console.log(report);
  await logError(ERROR_LEVELS.INFO, "importDuoduoData", "匯入完成", { added, updated, notified, warnings: parsed.warnings });
  // MIGRATION: SpreadsheetApp.getUi().alert(report) → 只印在終端機
  return report;
}

/** v5.10：只讀不寫，先看朵朵資料會被整理成什麼樣子 */
export async function previewDuoduoImport(src) {
  const v = n => src[n] || [];
  const r = parseDuoduoWorkbook(v(DUODUO.SHEET_STAFF), v(DUODUO.SHEET_CASES), v(DUODUO.SHEET_SCHEDULE),
    await _loadCheckinMap());
  console.log("服務員 " + Object.keys(r.staff).length + " 位；缺 UID：" + (r.staffMissingUid.join("、") || "無"));
  if (r.matchedByCheckin.length) console.log("由群組報到對應：\n" + r.matchedByCheckin.join("\n"));
  r.cases.forEach(c => console.log(
    `・${c.name}｜${c.stage}｜${c.living}｜服務員：${c.cwNames.join("、")}` +
    `（可開通 ${c.cwIds.length} 位）｜服務：${c.services.join("、") || "無"}｜時段：${c.schedule.join("；") || "無"}`));
  if (r.warnings.length) console.log("注意：\n" + r.warnings.join("\n"));
}

// ═══════════════════════════════════════════════════════════════
// 最小 xlsx 讀取器 → { 分頁名稱: 二維陣列 }，效果等同 getDataRange().getValues()：
// 矩形陣列、空白儲存格為 ""、數字為 Number、日期格式的儲存格為 Date（牆上時間放在 UTC 欄位）。
// ponytail: 不支援 zip64（>4GB）與加密檔；朵朵試算表遠小於此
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

export function readXlsx(path) {
  const f = _unzip(readFileSync(path));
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

// ── CLI ──
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  if (!file) {
    const id = process.env.DUODUO_SHEET_ID;
    console.log("用法：node scripts/import-duoduo.js 朵朵.xlsx [--preview]" +
      (id ? `\n下載朵朵試算表：https://docs.google.com/spreadsheets/d/${id}/export?format=xlsx` : ""));
    process.exit(1);
  }
  try {
    const src = readXlsx(file);
    if (process.argv.includes("--preview")) await previewDuoduoImport(src);
    else await importDuoduoData(src);
  } finally {
    await sql.end();
  }
}
