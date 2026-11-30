// ═══════════════════════════════════════════════════════════════
// Rich Menu 建立（GAS §17 setupRichMenu / setupCareworkerRichMenu / deleteAllRichMenus）
//
// 用法（圖片 2500×843 與 2500×1686，PNG/JPEG，1MB 以內）：
//   node --env-file=.env.local scripts/setup-rich-menus.js default    [assets/richmenu-default.png]
//   node --env-file=.env.local scripts/setup-rich-menus.js careworker [assets/richmenu-careworker.png]
//   node --env-file=.env.local scripts/setup-rich-menus.js delete-all
//
// MIGRATION: 選單圖原本從 Drive 讀取（RICHMENU_IMAGE_FILE_ID / RICHMENU_CW_IMAGE_FILE_ID），
//   改為讀本機檔案；建立後的選單 ID 存進 kv（RICHMENU_DEFAULT_ID / RICHMENU_CW_ID）。
// ═══════════════════════════════════════════════════════════════

import { readFileSync } from "node:fs";
import { sql, T, values, kvGet, kvPut, kvRemove } from "../lib/db.js";
import { _lineApi, linkCareworkerRichMenu } from "../lib/line.js";

/** 預設選單（家屬／照服員兩格）— 與 v5.3 相同，另把 ID 存到 kv */
async function setupRichMenu(imgPath = "assets/richmenu-default.png") {
  const menuDef = {
    size: { width: 2500, height: 843 },
    selected: true,
    name: "role-switch-v53",
    chatBarText: "切換身分",
    areas: [
      { bounds: { x: 0,    y: 0, width: 1250, height: 843 },
        action: { type: "postback", data: "role=family",     displayText: "我是家屬" } },
      { bounds: { x: 1250, y: 0, width: 1250, height: 843 },
        action: { type: "postback", data: "role=careworker", displayText: "我是照服員" } }
    ]
  };
  const richMenuId = await _createRichMenuWithImage(menuDef, imgPath);
  await _lineApi("post", `https://api.line.me/v2/bot/user/all/richmenu/${richMenuId}`);
  await kvPut("RICHMENU_DEFAULT_ID", richMenuId, null);
  console.log("✅ 已設為預設 Rich Menu：" + richMenuId);
}

/** v5.10：照服員六格選單（執行一次；換圖時重跑即可） */
async function setupCareworkerRichMenu(imgPath = "assets/richmenu-careworker.png") {
  const W = [0, 833, 1666, 2500], H = [0, 843, 1686];
  const cell = (c, r, data, text) => ({
    bounds: { x: W[c], y: H[r], width: W[c + 1] - W[c], height: H[r + 1] - H[r] },
    action: { type: "postback", data, displayText: text }
  });
  const menuDef = {
    size: { width: 2500, height: 1686 },
    selected: true,
    name: "careworker-v510",
    chatBarText: "照服員選單",
    areas: [
      cell(0, 0, "cw=brief",   "出發前摘要"),
      cell(1, 0, "cw=report",  "服務回報"),
      cell(2, 0, "cw=askcase", "個案提問"),
      cell(0, 1, "cw=general", "一般問題"),
      cell(1, 1, "cw=help",    "使用說明"),
      cell(2, 1, "role=family", "切換為家屬")
    ]
  };

  // 舊的照服員選單先刪掉
  const oldId = await kvGet("RICHMENU_CW_ID");
  if (oldId) await _lineApi("delete", `https://api.line.me/v2/bot/richmenu/${oldId}`);

  const richMenuId = await _createRichMenuWithImage(menuDef, imgPath);
  await kvPut("RICHMENU_CW_ID", richMenuId, null);
  console.log("✅ 照服員選單建立：" + richMenuId);

  // 既有的照服員一起換上
  const n = await linkCareworkerMenuForExisting();
  console.log("✅ 已套用到 " + n + " 位目前為照服員模式的使用者");
}

async function _createRichMenuWithImage(menuDef, imgPath) {
  const created = await _lineApi("post", "https://api.line.me/v2/bot/richmenu", menuDef);
  const richMenuId = JSON.parse(created.body).richMenuId;
  if (!richMenuId) throw new Error("建立 Rich Menu 失敗：" + created.body);

  const bytes = readFileSync(imgPath);
  const mime = /\.jpe?g$/i.test(imgPath) ? "image/jpeg" : "image/png";
  const up = await _lineApi("post", `https://api-data.line.me/v2/bot/richmenu/${richMenuId}/content`,
    bytes, mime);
  if (up.code >= 300) throw new Error("選單圖上傳失敗（檔案需小於 1MB、尺寸與選單一致）：" + up.body);
  return richMenuId;
}

/** 目前 role=careworker 的使用者全部套用照服員選單 */
async function linkCareworkerMenuForExisting() {
  let n = 0;
  for (const r of await values(sql`select user_id, role from ${T.user_profiles} order by joined_at nulls last, user_id`)) {
    if (r[0] && r[1] === "careworker" && await linkCareworkerRichMenu(String(r[0]))) n++;
  }
  return n;
}

/** 清掉所有 rich menu（重做時才用；會連預設選單一起刪） */
async function deleteAllRichMenus() {
  const res = await _lineApi("get", "https://api.line.me/v2/bot/richmenu/list");
  const menus = JSON.parse(res.body).richmenus || [];
  for (const m of menus) await _lineApi("delete", `https://api.line.me/v2/bot/richmenu/${m.richMenuId}`);
  await kvRemove("RICHMENU_CW_ID");
  await kvRemove("RICHMENU_DEFAULT_ID");
  console.log(`✅ 已刪除 ${menus.length} 個 rich menu`);
}

const [cmd, img] = process.argv.slice(2);
try {
  if (cmd === "default") await setupRichMenu(img);
  else if (cmd === "careworker") await setupCareworkerRichMenu(img);
  else if (cmd === "delete-all") await deleteAllRichMenus();
  else { console.log("用法：node scripts/setup-rich-menus.js default|careworker [圖片] | delete-all"); process.exitCode = 1; }
} finally {
  await sql.end();
}
