#!/usr/bin/env python3
"""把失智症小幫手（v5）試算表匯出的 .xlsx 複製到 Supabase schema 的對應資料表。

用法：
  1. Google 試算表 → 檔案 → 下載 → Microsoft Excel (.xlsx)
  2. 先執行 db/schema.sql 建立資料表
  3. DATABASE_URL="<非 pooled 連線字串>" python3 db/import_sheets.py 試算表.xlsx [--schema isupport_v5] [--replace]

說明：
  - 只用 Python 標準函式庫，資料經由 psql 的 \\copy 寫入（需要 psql 在 PATH 上）。
  - 欄位依 GAS v5.10 定義的「順序」對應，不依賴 xlsx 標題列文字（匯出檔有時缺欄名）；
    但標題列若有文字且與定義不同，會直接中止，避免欄位錯位。
  - 試算表的日期是台灣時間（GAS 專案時區），轉成 timestamptz 時以 +08:00 處理。
  - 資料表已有資料時預設拒絕匯入；加 --replace 會先清空這些資料表再匯入（整批在同一個交易中）。
"""
import csv, json, os, re, subprocess, sys, tempfile, zipfile
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone

TAIPEI = timezone(timedelta(hours=8))

# 工作表 → (資料表, [(欄位, 型別), ...])，順序與試算表欄位一致
SPEC = {
    "UserProfiles": ("user_profiles", [
        ("user_id", "text"), ("patient_title", "text"), ("relationship", "text"),
        ("disease_stage", "text"), ("living_situation", "text"), ("age_range", "text"),
        ("chronic_diseases", "text"), ("joined_at", "ts"), ("onboarding_done", "bool"),
        ("conversation_summary", "text"), ("role", "text"), ("display_name", "text")]),
    "KnowledgeBase": ("knowledge_base", [
        ("chunk_id", "text"), ("module_number", "int"), ("module_title", "text"),
        ("lesson_number", "int"), ("lesson_title", "text"), ("full_reference", "text"),
        ("tags", "text"), ("word_count", "int"), ("text", "text"), ("embedding", "float[]")]),
    "Conversations": ("conversations", [
        ("timestamp", "ts"), ("user_id", "text"), ("user_name", "text"),
        ("user_message", "text"), ("bot_response", "text"), ("chunks_used", "text"),
        ("rag_mode", "text"), ("response_mode", "text"), ("response_time_ms", "int"),
        ("input_tokens", "int"), ("output_tokens", "int"), ("total_tokens", "int"),
        ("cost_usd", "num"), ("cost_twd", "num"), ("question_scope", "text"),
        ("scope_name", "text"), ("scope_source", "text")]),
    "ErrorLog": ("error_log", [
        ("timestamp", "ts"), ("level", "text"), ("function", "text"),
        ("message", "text"), ("details", "text")]),
    "Stats": ("stats", [
        ("date", "date"), ("total_messages", "int"), ("unique_users", "int"),
        ("avg_response_ms", "int"), ("top_topics", "text"), ("input_tokens", "int"),
        ("output_tokens", "int"), ("total_tokens", "int"), ("total_cost_usd", "num"),
        ("total_cost_twd", "num")]),
    "Feedback": ("feedback", [
        ("timestamp", "ts"), ("user_id", "text"), ("conv_row_id", "text"),
        ("user_message_preview", "text"), ("response_mode", "text"),
        ("rating", "text"), ("feedback_type", "text")]),
    "Patients": ("patients", [
        ("patient_code", "text"), ("patient_name", "text"), ("family_user_ids", "text"),
        ("careworker_user_ids", "text"), ("note", "text"), ("created_at", "ts"),
        ("alias", "text"), ("source", "text"), ("birth_ym", "text"),
        ("dementia_stage", "text"), ("living_situation", "text"), ("medical_history", "text"),
        ("family_relation", "text"), ("behavior", "text"), ("care_arrangement", "text"),
        ("services", "text"), ("schedule", "text"), ("careworker_names", "text"),
        ("updated_at", "ts")]),
    "VisitLogs": ("visit_logs", [
        ("timestamp", "ts"), ("patient_code", "text"), ("patient_name", "text"),
        ("careworker_id", "text"), ("careworker_name", "text"), ("observation", "text"),
        ("report_id", "text"), ("structured_text", "text"), ("structured_json", "text"),
        ("confirm_status", "text"), ("confirmed_at", "ts")]),
    "GeneralQuestions": ("general_questions", [
        ("timestamp", "ts"), ("careworker_id", "text"), ("careworker_name", "text"),
        ("question", "text"), ("response_mode", "text"), ("bot_reply", "text"),
        ("chunks_used", "text")]),
    "GroupCheckins": ("group_checkins", [
        ("timestamp", "ts"), ("group_id", "text"), ("user_id", "text"),
        ("display_name", "text")]),
    "DoctorReviews": ("doctor_reviews", [
        ("review_id", "text"), ("session_id", "text"), ("reviewer", "text"),
        ("rating", "int"), ("comment", "text"), ("reviewed_at", "ts")]),
}

# ── xlsx 讀取（zip + XML，標準函式庫） ─────────────────────────────────────────
NS = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
      "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships"}
M = "{%s}" % NS["m"]


def ooxml_unescape(s):
    """xlsx 會把 XML 不允許的字元寫成 _xHHHH_（例如 \\x84 → _x0084_，字面的 _x 寫成 _x005F_），還原成原字元。"""
    return re.sub(r"_x([0-9A-Fa-f]{4})_", lambda m: chr(int(m.group(1), 16)), s)


def read_xlsx(path):
    """回傳 {工作表名稱: [[儲存格字串或 None, ...], ...]}（日期儲存格為 Excel 序號）。"""
    z = zipfile.ZipFile(path)
    shared = []
    if "xl/sharedStrings.xml" in z.namelist():
        for si in ET.fromstring(z.read("xl/sharedStrings.xml")).findall("m:si", NS):
            shared.append(ooxml_unescape("".join(t.text or "" for t in si.iter(M + "t"))))
    rels = {r.get("Id"): r.get("Target")
            for r in ET.fromstring(z.read("xl/_rels/workbook.xml.rels"))}
    sheets = {}
    for sh in ET.fromstring(z.read("xl/workbook.xml")).find("m:sheets", NS):
        target = rels[sh.get("{%s}id" % NS["r"])].lstrip("/")
        path_in_zip = target if target.startswith("xl/") else "xl/" + target
        rows = []
        for row in ET.fromstring(z.read(path_in_zip)).iter(M + "row"):
            cells = {}
            for c in row.findall("m:c", NS):
                t, v = c.get("t"), c.find("m:v", NS)
                if t == "s" and v is not None:
                    val = shared[int(v.text)]
                elif t == "inlineStr":
                    val = ooxml_unescape("".join(x.text or "" for x in c.iter(M + "t")))
                else:
                    val = v.text if v is not None else None
                letters = re.match(r"[A-Z]+", c.get("r")).group(0)
                idx = 0
                for ch in letters:
                    idx = idx * 26 + ord(ch) - 64
                cells[idx - 1] = val
            rowno = int(row.get("r")) - 1
            while len(rows) < rowno:          # 保留空白列的位置，讓錯誤訊息的列號正確
                rows.append([])
            rows.append([cells.get(i) for i in range(max(cells) + 1)] if cells else [])
        sheets[sh.get("name")] = rows
    return sheets


# ── 型別轉換 ─────────────────────────────────────────────────────────────────
def serial_to_dt(s):
    """Excel 序號（台灣時間的日期時間）→ aware datetime。"""
    return (datetime(1899, 12, 30) + timedelta(days=float(s))).replace(tzinfo=TAIPEI)


def is_number(s):
    return re.fullmatch(r"-?\d+(\.\d+)?([eE][+-]?\d+)?", s) is not None


def convert(val, typ):
    if val is None or str(val).strip() == "":
        return None
    s = str(val).strip()
    if typ == "text":
        return str(val)
    if typ == "ts":
        return serial_to_dt(s).isoformat(timespec="milliseconds") if is_number(s) else s
    if typ == "date":
        return serial_to_dt(s).date().isoformat() if is_number(s) else s
    if typ == "int":
        return str(int(float(s))) if is_number(s) else s   # 非數字交給資料庫報錯
    if typ == "num":
        return s
    if typ == "bool":
        return {"1": "true", "0": "false"}.get(s, s.lower())
    if typ == "float[]":                       # JSON 陣列 → Postgres 陣列字面值
        return "{" + ",".join(repr(float(x)) for x in json.loads(s)) + "}"
    raise ValueError(typ)


# ── 主流程 ───────────────────────────────────────────────────────────────────
def build_csvs(sheets, outdir):
    plan = []
    for sheet, (table, cols) in SPEC.items():
        rows = sheets.get(sheet)
        if rows is None:
            print(f"  略過 {sheet}：xlsx 中沒有這張工作表")
            continue
        header = rows[0] if rows else []
        for i, (col, _) in enumerate(cols):
            h = header[i] if i < len(header) else None
            if h not in (None, "") and h.strip() != col:
                sys.exit(f"中止：{sheet} 第 {i + 1} 欄標題是「{h}」，預期為「{col}」，欄位可能錯位")
        extra = [h for h in header[len(cols):] if h not in (None, "")]
        if extra:
            sys.exit(f"中止：{sheet} 有未定義的欄位 {extra}，請先更新 SPEC 與 schema.sql")
        path = os.path.join(outdir, table + ".csv")
        n = 0
        with open(path, "w", newline="", encoding="utf-8") as f:
            w = csv.writer(f)
            for lineno, row in enumerate(rows[1:], start=2):
                if not any(v not in (None, "") for v in row):
                    continue                   # 整列空白
                try:
                    w.writerow([convert(row[i] if i < len(row) else None, typ)
                                for i, (_, typ) in enumerate(cols)])
                except Exception as e:
                    sys.exit(f"中止：{sheet} 第 {lineno} 列轉換失敗：{e}")
                n += 1
        plan.append((sheet, table, [c for c, _ in cols], path, n))
    unknown = sorted(set(sheets) - set(SPEC))
    if unknown:
        print(f"  未匯入的工作表（無對應資料表）：{unknown}")
    return plan


def load(plan, schema, replace):
    tables = [f"{schema}.{t}" for _, t, _, _, _ in plan]
    sql = ["\\set ON_ERROR_STOP on", "begin;"]
    if replace:
        sql.append(f"truncate {', '.join(tables)} restart identity;")
    else:
        checks = " union all ".join(f"select '{t}' as t from {t} having count(*) > 0" for t in tables)
        sql.append(f"""do $$ declare nonempty text; begin
  select string_agg(t, ', ') into nonempty from ({checks}) x;
  if nonempty is not null then
    raise exception '以下資料表已有資料：%%。確定要覆蓋請加 --replace', nonempty;
  end if; end $$;""".replace("%%", "%"))
    for _, t, cols, path, _ in plan:
        col_list = ", ".join(f'"{c}"' for c in cols)
        sql.append(f"\\copy {schema}.{t} ({col_list}) from '{path}' with (format csv)")
    sql.append("commit;")
    sql.append(" union all ".join(f"select '{t}' as table, count(*) from {t}" for t in tables) + ";")
    sql_path = os.path.join(os.path.dirname(plan[0][3]), "load.sql")
    with open(sql_path, "w", encoding="utf-8") as f:
        f.write("\n".join(sql) + "\n")
    url = os.environ.get("DATABASE_URL") or os.environ.get("POSTGRES_URL_NON_POOLING")
    if not url:
        sys.exit("請設定 DATABASE_URL（非 pooled 連線字串）")
    return subprocess.run(["psql", url, "-X", "-q", "-f", sql_path]).returncode


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    if len(args) != 1:
        sys.exit(__doc__)
    schema = "isupport_v5"
    if "--schema" in sys.argv:
        schema = sys.argv[sys.argv.index("--schema") + 1]
        args = [a for a in args if a != schema]
    if not re.fullmatch(r"[a-z_][a-z0-9_]*", schema):
        sys.exit(f"schema 名稱不合法：{schema}")
    print(f"讀取 {args[0]}")
    sheets = read_xlsx(args[0])
    with tempfile.TemporaryDirectory() as tmp:
        plan = build_csvs(sheets, tmp)
        for sheet, table, _, _, n in plan:
            print(f"  {sheet:17} → {schema}.{table:18} {n:5} 列")
        print("寫入資料庫…", flush=True)
        sys.exit(load(plan, schema, "--replace" in sys.argv))


if __name__ == "__main__":
    main()
