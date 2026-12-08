// ═══════════════════════════════════════════════════════════════
// 手動匯入機構試算表（.xlsx 檔）→ Patients 表
// 平常不需要：群組有人報到、或管理後台按「立即同步」時，會自動下載該群組的試算表並匯入。
// 用於本機測試，或試算表不能設為公開連結時。
//
//   node scripts/import-org.js 機構.xlsx --prefix DD --name 朵朵居家服務 [--group <群組 ID>] [--preview]
//     --prefix  個案代碼前綴（1–4 個英文字母；與後台設定的相同，才會更新同一批個案）
//     --name    機構名稱（寫進個案的 source）
//     --group   只用這個群組的報到暱稱補 UID（省略時看所有群組）
//     --preview 只解析、不寫入
// ═══════════════════════════════════════════════════════════════

import { readFileSync } from "node:fs";
import { sql } from "../lib/db.js";
import { importOrgData, loadCheckinMap, parseOrgWorkbook, readXlsx } from "../lib/orgsheet.js";

const args = process.argv.slice(2);
const opt = name => { const i = args.indexOf("--" + name); return i >= 0 ? args[i + 1] : ""; };
const file = args[0], prefix = (opt("prefix") || "").toUpperCase(), name = opt("name"), groupId = opt("group");

if (!file || file.startsWith("--") || !/^[A-Z]{1,4}$/.test(prefix) || !name) {
  console.log("用法：node scripts/import-org.js 機構.xlsx --prefix DD --name 機構名稱 [--group 群組ID] [--preview]");
  process.exit(1);
}
try {
  const src = readXlsx(readFileSync(file));
  if (args.includes("--preview")) {
    const r = parseOrgWorkbook(src, await loadCheckinMap(groupId));
    console.log("服務員 " + Object.keys(r.staff).length + " 位；缺 UID：" + (r.staffMissingUid.join("、") || "無"));
    if (r.matchedByCheckin.length) console.log("由群組報到對應：\n" + r.matchedByCheckin.join("\n"));
    r.cases.forEach(c => console.log(
      `・${c.name}｜${c.stage}｜${c.living}｜服務員：${c.cwNames.join("、")}` +
      `（可開通 ${c.cwIds.length} 位）｜服務：${c.services.join("、") || "無"}｜時段：${c.schedule.join("；") || "無"}`));
    if (r.warnings.length) console.log("注意：\n" + r.warnings.join("\n"));
  } else {
    await importOrgData(src, { name, prefix, groupId });
  }
} finally {
  await sql.end();
}
