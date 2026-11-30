// 檢查：每個 async 函式的呼叫處都有 await（移植時最容易漏掉的錯誤）
//   node scripts/check-awaits.js
// 規則：找出 lib/、api/、scripts/ 中所有 async function 名稱，逐一列出沒有緊接在 await 後面的呼叫。
// 允許的例外：safeExecute 的回呼 `() => fn(...)`（safeExecute 會 await 回呼的結果）。
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const files = ["lib", "api", "api/cron", "scripts"].flatMap(d =>
  readdirSync(join(root, d)).filter(f => f.endsWith(".js")).map(f => join(root, d, f)));
const src = Object.fromEntries(files.map(f => [f, readFileSync(f, "utf8")]));

const asyncNames = new Set();
for (const s of Object.values(src)) for (const m of s.matchAll(/async function (\w+)/g)) asyncNames.add(m[1]);
asyncNames.delete("POST"); asyncNames.delete("GET");

const problems = [];
let checked = 0;
for (const [f, s] of Object.entries(src)) {
  s.split("\n").forEach((line, i) => {
    if (/^\s*(\/\/|\*|import\b)/.test(line)) return;
    for (const name of asyncNames) {
      for (const m of line.matchAll(new RegExp(`(?<![\\w.])${name}\\(`, "g"))) {
        const before = line.slice(0, m.index);
        if (/function\s+$/.test(before)) continue;                         // 定義本身
        if ((before.match(/"/g) || []).length % 2) continue;                 // 字串內的文字
        checked++;
        if (/await\s+[(!]*$/.test(before)) continue;
        if (/safeExecute\(.*=>\s*$/.test(before)) continue;
        problems.push(`${f.replace(root, "")}:${i + 1}  ${name}()  →  ${line.trim()}`);
      }
    }
  });
}
console.log(`async 函式 ${asyncNames.size} 個，呼叫處 ${checked} 個`);
if (problems.length) { console.log("未 await 的呼叫：\n" + problems.join("\n")); process.exit(1); }
console.log("PASS：所有呼叫處都有 await");
