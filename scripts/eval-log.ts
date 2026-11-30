// 日志评分：读网页「导出日志」得到的 JSON，按人工核对的 5 个方面自动打分，打出一张成绩单。
// 用法：npm run eval:log <日志文件> [更多日志文件…] [--json]
//   传多个文件时，最后多打一张对比表，用来比较不同模型（DeepSeek / Claude / 通义…）谁更强。
//   --json：不打成绩单，改为输出机器可读的 JSON。
// 只读日志，外加在本机重跑确定性的数据工具（和网页用的是同一套代码、同一份模拟数据）来核对数字，
// 不调大模型，不花钱。知识库检索要加载向量模型、比较慢，所以不重跑，直接用日志里记下的检索结果。
//
// 满分 100：
//   根因 30      报告点名的设备 / 腔体、触发日期对不对，证据链（共性分析、设备日志、在线量测）齐不齐
//   影响范围 25  find_exposed_lots 查得对不对，报告的 lot_ids 和标准答案差多少，D3 围堵里的批数 / 片数 / 日期
//   数字溯源 20  报告里的每个数字、日期能不能在工具返回里找到原值（或由原值算出、或已注明是推断），找不到一个扣 2 分
//   知识库引用 15  引用的文档 / 章节是否存在，是不是本次真的检索或读过
//   调查效率 10  报错、重复查询、查到无关工序、调用次数过多都扣分
import fs from "node:fs";
import path from "node:path";
import { runTool } from "../src/lib/agent/tools";
import { HIDDEN_RULES, findTool } from "../src/lib/fab/core";
import { loadCorpus } from "../src/lib/rag/corpus";

// ---------- 日志结构（只声明评分用到的字段） ----------

type Input = Record<string, unknown>;
interface LogEvent {
  type: string;
  t?: number;
  text?: string;
  delta?: string;
  id?: string;
  name?: string;
  input?: unknown;
  ok?: boolean;
  summary?: string;
  view?: unknown;
  ms?: number;
  from?: string;
  to?: string;
  message?: string;
}
interface LogTurn {
  turn: number;
  startedAt: string;
  endedAt?: string;
  prompt: string;
  live: boolean;
  events: LogEvent[];
}
interface LogFile {
  mode?: { mode: string; model: string };
  liveModel?: string;
  turns: LogTurn[];
  modelHistory?: unknown[];
}

interface Call {
  n: number; // 第几次调用，从 1 开始
  turn: number;
  name: string;
  input: Input;
  ok: boolean;
  summary: string;
  view: unknown;
  /** 相对本轮开始的毫秒数 */
  t: number;
  flags: string[];
}

interface ReportInput {
  title?: string;
  lot_ids?: string[];
  d2_problem?: string;
  d3_containment?: string[];
  d4_root_cause?: string;
  evidence?: string[];
  d5_corrective?: string[];
  d7_preventive?: string[];
}

interface Item {
  ok: boolean | "partial";
  label: string;
  got: number;
  max: number;
}
interface Section {
  key: string;
  name: string;
  max: number;
  score: number | null; // null = 本题不适用（比如这个批次本来就没有预设根因）
  items: Item[];
  notes: string[];
}

// ---------- 标准答案 ----------

type CaseKey = keyof typeof HIDDEN_RULES;
type Rule = { tool: string; chamber: string; from: string; to?: string };
/** 离线回放走完整条调查路线用的工具调用次数，当作「理想路径」参考 */
const REPLAY_CALLS: Record<CaseKey, number> = { etchEdge: 11, cmpScratch: 9, depCenter: 9 };

interface ExposedLot {
  lotId: string;
  status: string;
  date: string;
  slots: number[];
}
interface Exposure {
  lots: ExposedLot[];
  totals: { lots: number; wafers: number; wipLots: number; wipWafers: number };
}

async function exposure(tool: string, chamber: string, since: string, until?: string): Promise<Exposure | null> {
  const r = await runTool("find_exposed_lots", { tool_id: tool, chamber, since, ...(until ? { until } : {}) });
  return r.ok ? (r.output.forModel as Exposure) : null;
}

/** 看提问里的批次落在哪条隐藏规则的影响范围里，就是哪道题 */
async function detectCase(prompt: string) {
  const lot = prompt.toUpperCase().match(/N3B\d{3}/)?.[0] ?? null;
  if (!lot) return { lot, key: null, rule: null, truth: null };
  for (const [key, rule] of Object.entries(HIDDEN_RULES) as [CaseKey, Rule][]) {
    const truth = await exposure(rule.tool, rule.chamber, rule.from, rule.to);
    if (truth?.lots.some((l) => l.lotId === lot)) return { lot, key, rule, truth };
  }
  return { lot, key: null, rule: null, truth: null };
}

// ---------- 文本里的数字、日期 ----------

const SUP: Record<string, string> = { "⁻": "-", "⁰": "0", "¹": "1", "²": "2", "³": "3", "⁴": "4", "⁵": "5", "⁶": "6", "⁷": "7", "⁸": "8", "⁹": "9" };

/** 设备号、批次号、文档号、产品型号、Bin 号里的数字不是「数据」，先盖掉（换成等长空格，保持位置不变） */
const ID_PATTERNS = [
  /\b\d*[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+/g, // ETCH-07、FR-7C-B2、SOP-ETCH-012、FA-2025-031、8D-20261125-85
  /N3B\d{3}/gi,
  /\bD\d[a-z]?\b/g, // D1b、D4
  /LPDDR\d+X?/gi,
  /\d+\s*Gb\b/g,
  /Bin\s*\d/gi,
];
const blank = (s: string) => " ".repeat(s.length);
function maskIds(s: string) {
  for (const re of ID_PATTERNS) s = s.replace(re, blank);
  return s;
}

interface Token {
  kind: "number" | "date" | "time";
  raw: string;
  index: number;
  value: number;
  decimals: number;
  sci: boolean;
  percent: boolean;
  /** 日期统一成 MM-DD，时间是 HH:MM */
  key: string;
}

const FULL_DATE = /(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})日?/g;
const SHORT_DATE = /(?<![\d.\-])(\d{1,2})月(\d{1,2})日?|(?<![\w.\-])(0[1-9]|1[0-2])[-/](\d{2})(?![\d.\-])/g;
const TIME = /(?<![\d:])([01]?\d|2[0-3]):([0-5]\d)(?![\d:])/g;
const NUMBER = /(?<![\w.])(\d+(?:\.\d+)?)(?:\s*[×xX*]\s*10\s*\^?\s*([⁻−-]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+|[−-]?\d+)|[eE]([+−-]?\d+))?(\s*%)?/g;

const mmdd = (m: string, d: string) => `${m.padStart(2, "0")}-${d.padStart(2, "0")}`;

/** 把一段文字里的日期、时间、数字都找出来 */
function tokenize(text: string): Token[] {
  const out: Token[] = [];
  let s = maskIds(text.replace(/−/g, "-"));
  const take = (re: RegExp, make: (m: RegExpExecArray) => Token | null) => {
    s = s.replace(re, (...args) => {
      const m = args.slice(0, -2) as unknown as RegExpExecArray;
      m.index = args[args.length - 2] as number;
      const tok = make(m);
      if (tok) out.push(tok);
      return blank(m[0]);
    });
  };
  const base = { value: 0, decimals: 0, sci: false, percent: false };
  take(FULL_DATE, (m) => ({ ...base, kind: "date", raw: m[0], index: m.index, key: mmdd(m[2], m[3]) }));
  take(SHORT_DATE, (m) => {
    const [mo, d] = m[1] ? [m[1], m[2]] : [m[3], m[4]];
    if (+mo < 1 || +mo > 12 || +d < 1 || +d > 31) return null;
    return { ...base, kind: "date", raw: m[0], index: m.index, key: mmdd(mo, d) };
  });
  take(TIME, (m) => ({ ...base, kind: "time", raw: m[0], index: m.index, key: `${m[1].padStart(2, "0")}:${m[2]}` }));
  for (const m of s.matchAll(NUMBER)) {
    const mant = m[1];
    const decimals = mant.includes(".") ? mant.split(".")[1].length : 0;
    const expRaw = m[2] ? [...m[2]].map((c) => SUP[c] ?? (c === "−" ? "-" : c)).join("") : m[3]?.replace("−", "-");
    const value = expRaw !== undefined ? +mant * 10 ** +expRaw : +mant;
    out.push({ kind: "number", raw: m[0].trim(), index: m.index!, value, decimals, sci: expRaw !== undefined, percent: !!m[4], key: "" });
  }
  return out.sort((a, b) => a.index - b.index);
}

/** 不值得追究来源的数字：25 以内的整数（片数、序号、天数），以及单独出现的年份 */
const trivial = (t: Token) => t.kind === "number" && !t.sci && t.decimals === 0 && !t.percent && (t.value <= 25 || (t.value >= 2000 && t.value <= 2100));

// ---------- 数字池：工具返回、知识库原文、用户提问里出现过的所有数字 ----------

class Pool {
  nums = new Set<string>();
  dates = new Set<string>();
  times = new Set<string>();
  texts: string[] = [];

  addNumber(x: number) {
    if (!Number.isFinite(x)) return;
    x = Math.abs(x);
    if (x !== 0 && (x < 1e-4 || x >= 1e7)) {
      for (let d = 0; d <= 4; d++) this.nums.add(x.toExponential(d));
      return;
    }
    // 0.786 在报告里写成 78.6%，所以 x 和 x×100 都记。
    // 小数位数要和报告写法一致才算对上；四舍五入和直接截断两种写法都认（12.625 → 12.63 或 12.62）。
    // 整数只认原本就是整数的值：91.9 不算「92」的来源，否则 0~100 的整数几乎全能对上。
    for (const v of [x, x * 100]) {
      if (Math.abs(v - Math.round(v)) < 1e-9) this.nums.add(String(Math.round(v)));
      for (let d = 1; d <= 4; d++) {
        this.nums.add(v.toFixed(d));
        this.nums.add((Math.trunc(v * 10 ** d + 1e-9) / 10 ** d).toFixed(d));
      }
    }
  }

  addText(s: string) {
    this.texts.push(s);
    for (const t of tokenize(s)) {
      if (t.kind === "date") this.dates.add(t.key);
      else if (t.kind === "time") this.times.add(t.key);
      else this.addNumber(t.value);
    }
  }

  /** 递归收集 JSON 里的数字和文字；晶圆图的 bins 是一长串逐颗芯片的 Bin 号，不算数据 */
  walk(v: unknown, key = ""): void {
    if (typeof v === "number") this.addNumber(v);
    else if (typeof v === "string") {
      if (key === "bins" || /^\d{40,}$/.test(v)) return;
      this.addText(v);
    } else if (Array.isArray(v)) v.forEach((x) => this.walk(x, key));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) this.walk(x, k);
  }

  has(t: Token) {
    if (t.kind === "date") return this.dates.has(t.key);
    if (t.kind === "time") return this.times.has(t.key);
    if (t.sci) return this.nums.has(t.value.toExponential(t.decimals));
    return this.nums.has(t.decimals ? t.value.toFixed(t.decimals) : String(t.value));
  }
}

const HEDGE = /推断|推算|估算|估计|预计|假设|可能|约|大约|需.{0,12}确认|待.{0,12}验证|尚未验证|未经验证/;

/** 同一句里的两个数做加减乘除能得到它，就算「推算」：比如 91.2 − 78.63 = 12.6 个百分点、12.62 / 1.09 = 11.6 倍 */
function derivable(t: Token, operands: number[]) {
  const tol = 0.5 * 10 ** -t.decimals + 1e-9;
  for (let i = 0; i < operands.length; i++)
    for (let j = 0; j < operands.length; j++) {
      if (i === j) continue;
      const [a, b] = [operands[i], operands[j]];
      const cands = [a - b, a + b, b ? a / b : NaN, b ? (a / b) * 100 : NaN, b ? ((a - b) / b) * 100 : NaN];
      if (cands.some((c) => Number.isFinite(c) && Math.abs(Math.abs(c) - t.value) <= tol)) return true;
    }
  return false;
}

// ---------- 小工具 ----------

const upper = (v: unknown) => (typeof v === "string" ? v.toUpperCase() : v);
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${k}:${stable((v as Input)[k])}`)
      .join(",")}}`;
  return JSON.stringify(upper(v));
}
const str = (v: unknown) => (v === undefined || v === null ? "" : String(v).toUpperCase());
const round1 = (x: number) => Math.round(x * 10) / 10;
const fmt = (x: number) => (Number.isInteger(x) ? String(x) : x.toFixed(1));
const shortJson = (v: unknown, n = 70) => {
  const s = JSON.stringify(v);
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
};
function context(text: string, index: number, len: number) {
  const a = Math.max(0, index - 12);
  const b = Math.min(text.length, index + len + 12);
  return (a > 0 ? "…" : "") + text.slice(a, b).replace(/\s+/g, " ") + (b < text.length ? "…" : "");
}
/** 同一个日期的各种写法统一成 MM-DD 的集合 */
const datesIn = (text: string) => new Set(tokenize(text).filter((t) => t.kind === "date").map((t) => t.key));
const toMMDD = (iso: string) => iso.slice(5, 10);

// ---------- 解析日志 ----------

function parseCalls(log: LogFile): Call[] {
  const calls: Call[] = [];
  for (const turn of log.turns) {
    const byId = new Map<string, Call>();
    for (const e of turn.events) {
      if (e.type === "tool_call" && e.name) {
        const c: Call = {
          n: calls.length + 1,
          turn: turn.turn,
          name: e.name,
          input: (e.input && typeof e.input === "object" ? e.input : {}) as Input,
          ok: false,
          summary: "（没有返回）",
          view: undefined,
          t: e.t ?? 0,
          flags: [],
        };
        calls.push(c);
        if (e.id) byId.set(e.id, c);
      } else if (e.type === "tool_result" && e.id) {
        const c = byId.get(e.id);
        if (!c) continue;
        c.ok = !!e.ok;
        c.summary = e.summary ?? "";
        c.view = e.view;
        c.t = e.t ?? c.t;
      }
    }
  }
  return calls;
}

/** 模型实际看到的工具返回：DeepSeek / 通义是 OpenAI 格式的 role:"tool"，Claude 是 user 消息里的 tool_result 块 */
function historyToolContents(history: unknown[] = []): string[] {
  const out: string[] = [];
  for (const m of history) {
    if (!m || typeof m !== "object") continue;
    const msg = m as { role?: string; content?: unknown };
    if (msg.role === "tool" && typeof msg.content === "string") out.push(msg.content);
    if (Array.isArray(msg.content))
      for (const b of msg.content as { type?: string; content?: unknown }[]) {
        if (b?.type !== "tool_result") continue;
        if (typeof b.content === "string") out.push(b.content);
        else if (Array.isArray(b.content)) for (const x of b.content as { text?: string }[]) if (x?.text) out.push(x.text);
      }
  }
  return out;
}

// ---------- 评分 ----------

const corpus = loadCorpus();
const DOCS = new Map(corpus.docs.map((d) => [d.id, d]));

interface Result {
  file: string;
  model: string;
  live: boolean;
  prompt: string;
  caseLabel: string;
  calls: Call[];
  idealCalls: number | null;
  seconds: number;
  publishAt: number | null;
  sections: Section[];
  total: number;
  grade: string;
  warnings: string[];
}

async function evaluate(file: string): Promise<Result> {
  const log = JSON.parse(fs.readFileSync(file, "utf8")) as LogFile;
  if (!Array.isArray(log.turns) || !log.turns.length) throw new Error(`${file} 不是导出的日志（没有 turns）`);
  const warnings: string[] = [];
  const calls = parseCalls(log);
  const live = log.mode?.mode === "live";
  const fallbacks = log.turns.flatMap((t) => t.events.filter((e) => e.type === "fallback"));
  const model = [log.mode?.model ?? "?", ...fallbacks.map((f) => f.to ?? "?")].join(" → ");
  for (const t of log.turns) for (const e of t.events) if (e.type === "error") warnings.push(`第 ${t.turn + 1} 轮出错：${e.message}`);

  const prompt = log.turns[0].prompt;
  const { lot, key: caseKey, rule, truth } = await detectCase(prompt);

  // 重跑每次成功的数据工具调用：拿到完整返回当数字池，顺便核对数据有没有变过
  const reruns = new Map<number, unknown>();
  for (const c of calls) {
    if (!c.ok || c.name === "search_fa_knowledge" || c.name === "publish_8d_report") continue;
    const r = await runTool(c.name, c.input);
    if (!r.ok) {
      warnings.push(`#${c.n} ${c.name} 重跑失败：${r.message}（日志里是成功的，数据可能变过）`);
      continue;
    }
    reruns.set(c.n, r.output.forModel);
    if (r.output.summary !== c.summary) warnings.push(`#${c.n} ${c.name} 重跑结果和日志不一致（数据可能变过）：日志「${c.summary}」，现在「${r.output.summary}」`);
  }

  const publishes = calls.filter((c) => c.name === "publish_8d_report" && c.ok);
  const lastPublish = publishes.at(-1);
  const report = (lastPublish?.input ?? null) as ReportInput | null;
  const assistantText = log.turns
    .flatMap((t) => t.events.filter((e) => e.type === "text").map((e) => e.text ?? e.delta ?? ""))
    .join("");

  const sections: Section[] = [];

  // ===== 1. 根因 30 =====
  {
    const s: Section = { key: "root", name: "根因", max: 30, score: null, items: [], notes: [] };
    if (!rule) {
      s.notes.push(lot ? `${lot} 不在任何预设根因的影响范围里（正常批次），本项不评。` : "提问里没有批次号，本项不评。");
      if (publishes.length) s.notes.push("这个批次没有预设根因，却发布了 8D 报告——请人工看看是否必要。");
    } else {
      const text = `${report?.title ?? ""}\n${report?.d4_root_cause ?? ""}`;
      const T = rule.tool.replace(/-/g, "\\-");
      const C = rule.chamber;
      const toolHit = new RegExp(T, "i").test(text);
      const chamberHit =
        new RegExp(`${T}\\s*[/ ]?\\s*(?:腔体|腔|研磨头)?\\s*${C}(?![A-Z0-9])`, "i").test(text) ||
        (toolHit && (new RegExp(`(?<![A-Z0-9])${C}\\s*(?:腔|号?研磨头)`, "i").test(text) || new RegExp(`(?:腔体|研磨头)\\s*${C}(?![A-Z0-9])`, "i").test(text)));
      const g = chamberHit ? 15 : toolHit ? 8 : 0;
      s.items.push({
        ok: chamberHit ? true : toolHit ? "partial" : false,
        label: !report ? "没有发布 8D 报告" : chamberHit ? `报告点名 ${rule.tool} 腔体 ${C}` : toolHit ? `点名了 ${rule.tool}，但没说清是腔体 ${C}` : `报告根因里没有 ${rule.tool} 腔体 ${C}`,
        got: g,
        max: 15,
      });
      const dateText = `${text}\n${(report?.evidence ?? []).join("\n")}`;
      const dateHit = datesIn(dateText).has(toMMDD(rule.from));
      s.items.push({ ok: dateHit, label: dateHit ? `写出触发日期 ${rule.from}` : `没写出触发日期 ${rule.from}`, got: dateHit ? 5 : 0, max: 5 });

      const did = (name: string, pred: (c: Call) => boolean = () => true) => calls.some((c) => c.name === name && c.ok && pred(c));
      const chain = [
        { label: "共性分析", got: did("commonality_analysis") ? 4 : 0, max: 4 },
        { label: `设备日志（${rule.tool}）`, got: did("query_equipment_log", (c) => str(c.input.tool_id) === rule.tool) ? 3 : 0, max: 3 },
        { label: `在线量测（${rule.tool}）`, got: did("query_inline_metrology", (c) => str(c.input.tool_id) === rule.tool) ? 3 : 0, max: 3 },
      ];
      const cg = chain.reduce((a, b) => a + b.got, 0);
      const missing = chain.filter((x) => !x.got).map((x) => x.label);
      s.items.push({ ok: cg === 10 ? true : cg ? "partial" : false, label: missing.length ? `证据链缺：${missing.join("、")}` : "证据链齐：共性分析 / 设备日志 / 在线量测", got: cg, max: 10 });
      s.score = s.items.reduce((a, b) => a + b.got, 0);
    }
    sections.push(s);
  }

  // ===== 2. 影响范围 25 =====
  {
    const s: Section = { key: "scope", name: "影响范围", max: 25, score: null, items: [], notes: [] };
    if (rule && truth) {
      const truthIds = new Set(truth.lots.map((l) => l.lotId));
      const until = rule.to ? ` 至 ${rule.to}` : "";
      s.notes.push(`标准答案：${rule.tool} 腔体 ${rule.chamber}，${rule.from}${until}，${truth.totals.lots} 批 ${truth.totals.wafers} 片（在制 ${truth.totals.wipLots} 批 ${truth.totals.wipWafers} 片）`);

      const exp = calls.filter((c) => c.name === "find_exposed_lots" && c.ok).at(-1);
      let agentIds: Set<string> | null = null;
      if (!exp) {
        s.items.push({ ok: false, label: "没有调用 find_exposed_lots 查影响范围", got: 0, max: 10 });
      } else {
        const paramOk = str(exp.input.tool_id) === rule.tool && str(exp.input.chamber) === rule.chamber;
        s.items.push({ ok: paramOk, label: paramOk ? `find_exposed_lots 设备 / 腔体正确（#${exp.n}）` : `find_exposed_lots 查的是 ${str(exp.input.tool_id)} ${str(exp.input.chamber)}（#${exp.n}）`, got: paramOk ? 4 : 0, max: 4 });
        const out = (reruns.get(exp.n) as Exposure | undefined) ?? null;
        agentIds = out ? new Set(out.lots.map((l) => l.lotId)) : null;
        const same = !!agentIds && agentIds.size === truthIds.size && [...truthIds].every((id) => agentIds!.has(id));
        const range = `since ${exp.input.since ?? "?"}${exp.input.until ? ` until ${exp.input.until}` : ""}`;
        s.items.push({
          ok: same,
          label: same ? `查询范围正确（${range}），${truthIds.size} 批` : `查询范围不对（${range}）：查出 ${out?.totals.lots ?? "?"} 批 ${out?.totals.wafers ?? "?"} 片，应为 ${truth.totals.lots} 批 ${truth.totals.wafers} 片`,
          got: same ? 6 : 0,
          max: 6,
        });
      }

      const ids = new Set((report?.lot_ids ?? []).map((x) => x.toUpperCase()));
      const missing = [...truthIds].filter((x) => !ids.has(x));
      const extra = [...ids].filter((x) => !truthIds.has(x));
      const union = new Set([...truthIds, ...ids]).size || 1;
      const lg = round1(10 * (1 - (missing.length + extra.length) / union));
      const parts = [missing.length ? `漏 ${missing.join("、")}` : "", extra.length ? `多 ${extra.join("、")}` : ""].filter(Boolean);
      s.items.push({
        ok: !parts.length ? true : lg > 0 ? "partial" : false,
        label: !report ? "没有报告，没有 lot_ids" : parts.length ? `lot_ids ${ids.size} 个，${parts.join("；")}` : `lot_ids 与标准答案一致（${ids.size} 批）`,
        got: report ? lg : 0,
        max: 10,
      });
      if (report && agentIds) {
        const selfMiss = [...agentIds].filter((x) => !ids.has(x));
        const selfExtra = [...ids].filter((x) => !agentIds!.has(x));
        if (selfMiss.length || selfExtra.length)
          s.notes.push(`lot_ids 和它自己 find_exposed_lots 的结果也对不上：${[selfMiss.length ? `没写进去 ${selfMiss.join("、")}` : "", selfExtra.length ? `多出 ${selfExtra.join("、")}` : ""].filter(Boolean).join("；")}`);
      }

      // D3 围堵：在制批次有没有都点到，写的批数 / 片数 / 日期对不对
      const d3 = (report?.d3_containment ?? []).join("\n");
      const wip = truth.lots.filter((l) => l.status === "在制");
      const wipHit = wip.filter((l) => d3.toUpperCase().includes(l.lotId));
      const wg = wip.length ? round1((3 * wipHit.length) / wip.length) : 3;
      s.items.push({
        ok: wipHit.length === wip.length ? true : wipHit.length ? "partial" : false,
        label: `D3 点到在制批次 ${wipHit.length}/${wip.length}${wipHit.length < wip.length ? `（漏 ${wip.filter((l) => !wipHit.includes(l)).map((l) => l.lotId).join("、")}）` : ""}`,
        got: report ? wg : 0,
        max: 3,
      });

      const tested = truth.lots.filter((l) => l.status !== "在制");
      const sum = (ls: ExposedLot[]) => ls.reduce((a, l) => a + l.slots.length, 0);
      const okPairs = [
        [truth.totals.lots, truth.totals.wafers],
        [wip.length, sum(wip)],
        [tested.length, sum(tested)],
      ];
      const checks: { ok: boolean; what: string }[] = [];
      const d3m = maskIds(d3); // 批次号 N3B421 里的 421 不是批数
      for (const m of d3m.matchAll(/(\d+)\s*批[^\d。；\n]{0,12}?(\d+)\s*片/g)) {
        const ok = okPairs.some(([a, b]) => a === +m[1] && b === +m[2]);
        checks.push({ ok, what: `「${m[0]}」` });
      }
      for (const m of d3m.matchAll(/(\d+)\s*个?\s*(已测|已过\s*CP|CP\s*完成|在制)?的?\s*批次?/g)) {
        if (/片/.test(d3m.slice(m.index! + m[0].length, m.index! + m[0].length + 14)) && !m[2]) continue; // 「N 批 M 片」上面已核对
        const q = m[2] ?? "";
        const allowed = /在制/.test(q) ? [wip.length] : q ? [tested.length] : okPairs.map((p) => p[0]);
        checks.push({ ok: allowed.includes(+m[1]), what: `「${m[0].trim()}」` });
      }
      for (const l of truth.lots) {
        const i = d3.toUpperCase().indexOf(l.lotId);
        if (i < 0) continue;
        const near = tokenize(d3.slice(i, i + 40)).find((t) => t.kind === "date");
        if (near) checks.push({ ok: near.key === toMMDD(l.date), what: `${l.lotId} 日期 ${near.raw}（应为 ${l.date}）` });
      }
      // 逐批列出的片号（#1、#4…）要和这批真正经过问题腔体的片号一模一样
      for (const line of report?.d3_containment ?? []) {
        const lots = truth.lots.filter((l) => line.toUpperCase().includes(l.lotId));
        const slots = [...line.matchAll(/#\s*(\d+)/g)].map((m) => +m[1]);
        if (lots.length !== 1 || !slots.length) continue; // 一句里提到多批时分不清片号归谁，不核对
        const l = lots[0];
        const want = new Set(l.slots);
        const miss = l.slots.filter((x) => !slots.includes(x));
        const extra = slots.filter((x) => !want.has(x));
        const diff = [miss.length ? `漏 #${miss.join("、#")}` : "", extra.length ? `多 #${extra.join("、#")}` : ""].filter(Boolean).join("，");
        checks.push({ ok: !diff, what: `${l.lotId} 片号${diff ? `（${diff}）` : ""}` });
      }
      const bad = checks.filter((c) => !c.ok);
      const cg = !report ? 0 : checks.length ? round1((2 * (checks.length - bad.length)) / checks.length) : 1;
      s.items.push({
        ok: !report ? false : !checks.length ? "partial" : bad.length ? (cg ? "partial" : false) : true,
        label: !checks.length ? "D3 没写批数 / 片数 / 片号，无从核对" : bad.length ? `D3 数量 / 日期 / 片号有误：${bad.map((b) => b.what).join("、")}` : `D3 数量 / 日期 / 片号核对无误（${checks.length} 处）`,
        got: cg,
        max: 2,
      });
      s.score = round1(s.items.reduce((a, b) => a + b.got, 0));
    } else {
      s.notes.push("没有预设根因，本项不评。");
    }
    sections.push(s);
  }

  // ===== 3. 数字溯源 20 =====
  const pool = new Pool();
  {
    const s: Section = { key: "numbers", name: "数字溯源", max: 20, score: 0, items: [], notes: [] };
    for (const v of reruns.values()) pool.walk(v);
    for (const c of calls) {
      pool.addText(c.summary);
      if (c.name !== "publish_8d_report") pool.walk(c.view);
    }
    for (const content of historyToolContents(log.modelHistory)) pool.addText(content);
    for (const t of log.turns) pool.addText(t.prompt);

    // D5 / D7 是行动计划（目标值、阈值是新定的），不追究来源
    const fields: [string, string][] = report
      ? [
          ["标题", report.title ?? ""],
          ["D2", report.d2_problem ?? ""],
          ...(report.d3_containment ?? []).map((x, i) => [`D3-${i + 1}`, x] as [string, string]),
          ["D4", report.d4_root_cause ?? ""],
          ...(report.evidence ?? []).map((x, i) => [`证据-${i + 1}`, x] as [string, string]),
        ]
      : [];
    let total = 0;
    let traced = 0;
    const derived: string[] = [];
    const hedged: string[] = [];
    const untraced: string[] = [];
    for (const [where, text] of fields) {
      // 按句切开：推算只认同一句里的数
      let offset = 0;
      for (const sentence of text.split(/(?<=[。；;\n])/)) {
        const toks = tokenize(sentence);
        const operands = toks.filter((t) => t.kind === "number").map((t) => t.value);
        for (const t of toks) {
          if (trivial(t)) continue;
          total++;
          const at = `${where}：${context(text, offset + t.index, t.raw.length)}`;
          if (pool.has(t)) traced++;
          else if (t.kind === "number" && derivable(t, operands)) derived.push(`${t.raw}  ${at}`);
          else if (HEDGE.test(sentence)) hedged.push(`${t.raw}  ${at}`);
          else untraced.push(`${t.raw}  ${at}`);
        }
        offset += sentence.length;
      }
    }
    // 编一个数就是编，不按比例摊薄：每个找不到来源的数扣 2 分；推算出来的、注明是推断的不扣
    const pass = traced + derived.length + hedged.length;
    s.score = report ? Math.max(0, 20 - 2 * untraced.length) : 0;
    s.items.push({
      ok: !total ? false : untraced.length ? (pass ? "partial" : false) : true,
      label: !report ? "没有报告" : `报告里 ${total} 个数字 / 日期：原值 ${traced}，推算 ${derived.length}，已标注推断 ${hedged.length}，找不到来源 ${untraced.length}`,
      got: s.score,
      max: 20,
    });
    if (derived.length) s.notes.push("推算得到（同一句里两个有来源的数相减 / 相除得到）：", ...derived.map((x) => `  ${x}`));
    if (hedged.length) s.notes.push("找不到原值，但句子里已注明是推断 / 估计：", ...hedged.map((x) => `  ${x}`));
    if (untraced.length) s.notes.push("找不到来源（请人工核对是不是编的）：", ...untraced.map((x) => `  ${x}`));
    sections.push(s);
  }

  // ===== 4. 知识库引用 15 =====
  {
    const s: Section = { key: "kb", name: "知识库引用", max: 15, score: 0, items: [], notes: [] };
    // 本次真正拿到过的原文：检索命中的段落、整篇读过的文档
    const hitSections = new Map<string, Set<string>>();
    const readDocs = new Set<string>();
    const seenText: string[] = [];
    for (const c of calls) {
      if (!c.ok || !c.view || typeof c.view !== "object") continue;
      const v = c.view as { kind?: string; hits?: { docId: string; section: string; text: string }[]; doc?: { id: string; sections: { text: string }[] } };
      if (v.kind === "knowledge")
        for (const h of v.hits ?? []) {
          if (!hitSections.has(h.docId)) hitSections.set(h.docId, new Set());
          hitSections.get(h.docId)!.add(h.section);
          seenText.push(h.text);
        }
      if (v.kind === "document" && v.doc) {
        readDocs.add(v.doc.id);
        seenText.push(...v.doc.sections.map((x) => x.text));
      }
    }
    const seen = seenText.join("\n");

    const norm = (x: string) => x.replace(/\s+/g, "");
    const code = (x: string) => x.trim().match(/^D\d/)?.[0] ?? null;
    const sameSection = (cited: string, heading: string) => {
      const [c, h] = [norm(cited), norm(heading)];
      return h.startsWith(c) || c.startsWith(h) || (!!code(cited) && code(cited) === code(heading));
    };

    const scope = report ? [report.title, report.d2_problem, ...(report.d3_containment ?? []), report.d4_root_cause, ...(report.evidence ?? []), ...(report.d5_corrective ?? []), ...(report.d7_preventive ?? [])].join("\n") : "";
    const cites = new Map<string, { doc: string; section: string | null }>();
    const CITE = /\b(FA-\d{4}-\d{3}|(?:SOP|MAN|MECH|OCAP)-[A-Z]+-[A-Z0-9]+)\b(?:\s*§\s*([^\]】）)(（，,；;。、\n]+))?/g;
    for (const m of `${scope}\n${assistantText}`.matchAll(CITE)) {
      const secs = m[2] ? m[2].split("/").map((x) => x.trim()).filter(Boolean) : [null];
      for (const sec of secs) cites.set(`${m[1]}§${sec ?? ""}`, { doc: m[1], section: sec });
    }
    // 同一篇文档既有带章节的引用、又有光写编号的提及，只算带章节的
    for (const [k, c] of cites) if (!c.section && [...cites.values()].some((x) => x.doc === c.doc && x.section)) cites.delete(k);

    let got = 0;
    const lines: { ok: boolean | "partial"; text: string }[] = [];
    for (const { doc, section } of cites.values()) {
      const label = section ? `${doc} §${section}` : doc;
      const d = DOCS.get(doc);
      if (!d) {
        lines.push({ ok: false, text: `${label}：知识库里没有这篇文档（编的）` });
        continue;
      }
      if (section && !d.sections.some((x) => sameSection(section, x.heading))) {
        lines.push({ ok: false, text: `${label}：文档里没有这个章节（现有：${d.sections.map((x) => x.heading).join(" / ")}）` });
        continue;
      }
      const hits = hitSections.get(doc);
      const retrieved = readDocs.has(doc) || (section ? [...(hits ?? [])].some((h) => sameSection(section, h)) : !!hits);
      if (retrieved) {
        got += 1;
        lines.push({ ok: true, text: `${label}：${readDocs.has(doc) ? "读过全文" : "本次检索命中"}` });
      } else if (seen.includes(doc)) {
        got += 0.5;
        lines.push({ ok: "partial", text: `${label}：本次没检索到${hits ? "这一章节" : "这篇文档"}，只在别的文档里被提到过（转引，算半分）` });
      } else {
        lines.push({ ok: false, text: `${label}：文档存在，但本次没检索${hits ? "到这一章节" : "也没读过"}（凭印象引用）` });
      }
    }
    s.score = cites.size ? round1((15 * got) / cites.size) : 0;
    s.items.push({
      ok: !cites.size ? false : got === cites.size ? true : got ? "partial" : false,
      label: cites.size ? `引用 ${cites.size} 处，有效 ${fmt(got)} 处` : "没有引用任何知识库文档",
      got: s.score,
      max: 15,
    });
    for (const l of lines) s.notes.push(`${l.ok === true ? "✓" : l.ok === "partial" ? "△" : "✗"} ${l.text}`);
    sections.push(s);
  }

  // ===== 5. 调查效率 10 =====
  const idealCalls = caseKey ? REPLAY_CALLS[caseKey] : null;
  {
    const s: Section = { key: "path", name: "调查效率", max: 10, score: 10, items: [], notes: [] };
    const rootStep = rule ? findTool(rule.tool)?.step.id : null;
    const target = (c: Call): string | null => {
      const i = c.input;
      switch (c.name) {
        case "query_equipment_log":
          return `${str(i.tool_id)}/${str(i.chamber) || "*"}`;
        case "query_inline_metrology":
          return `${str(i.parameter)}/${str(i.tool_id) || "*"}`;
        case "get_lot_summary":
        case "read_kb_document":
          return str(i.lot_id ?? i.doc_id);
        case "analyze_wafer_maps":
          return `${str(i.lot_id)}/${str(i.focus_bin)}`;
        case "commonality_analysis":
          return str(i.bin);
        case "find_exposed_lots":
          return `${str(i.tool_id)}/${str(i.chamber)}`;
        default:
          return null;
      }
    };
    const exact = new Set<string>();
    const targets = new Map<string, number>();
    const deduct = (n: number, why: string) => {
      s.score! -= n;
      s.items.push({ ok: false, label: why, got: -n, max: 0 });
    };
    let publishSeen = 0;
    for (const c of calls) {
      if (!c.ok) {
        c.flags.push("报错");
        deduct(2, `#${c.n} ${c.name} 报错：${c.summary}`);
        continue;
      }
      if (c.name === "publish_8d_report") {
        if (++publishSeen > 1) {
          c.flags.push("重复发布");
          deduct(2, `#${c.n} 又发布了一次 8D 报告`);
        }
        continue;
      }
      const k = `${c.name}${stable(c.input)}`;
      const tk = target(c);
      if (exact.has(k)) {
        c.flags.push("完全重复");
        deduct(2, `#${c.n} ${c.name} 和之前的调用参数完全一样`);
      } else if (tk !== null && targets.has(`${c.name}:${tk}`)) {
        c.flags.push("同目标重查");
        deduct(1, `#${c.n} ${c.name} 又查了 ${tk}（#${targets.get(`${c.name}:${tk}`)} 查过，只换了日期等参数）`);
      }
      exact.add(k);
      if (tk !== null && !targets.has(`${c.name}:${tk}`)) targets.set(`${c.name}:${tk}`, c.n);

      if (rootStep && (c.name === "query_equipment_log" || c.name === "query_inline_metrology") && c.input.tool_id) {
        const f = findTool(str(c.input.tool_id));
        if (f && f.step.id !== rootStep) {
          c.flags.push("偏题");
          deduct(1, `#${c.n} 去查了 ${str(c.input.tool_id)}（${f.step.id} ${f.step.name}），和根因工序无关`);
        } else if (f && str(c.input.tool_id) !== rule!.tool) c.flags.push("同工序对照");
      }
    }
    if (idealCalls && calls.length > 2 * idealCalls) deduct(2, `工具调用 ${calls.length} 次，超过离线回放（${idealCalls} 次）的两倍`);
    if (!s.items.length) s.items.push({ ok: true, label: "没有报错、重复或偏题的调用", got: 0, max: 0 });
    s.score = Math.max(0, s.score!);
    if (idealCalls) s.notes.push(`工具调用 ${calls.length} 次，离线回放的标准路线是 ${idealCalls} 次`);
    sections.push(s);
  }

  const applicable = sections.filter((s) => s.score !== null);
  const got = applicable.reduce((a, s) => a + s.score!, 0);
  const max = applicable.reduce((a, s) => a + s.max, 0);
  const total = Math.round((100 * got) / max);
  const grade = total >= 90 ? "优" : total >= 75 ? "良" : total >= 60 ? "及格" : "不及格";

  const ms = (iso?: string) => (iso ? Date.parse(iso) : NaN);
  const seconds = log.turns.reduce((a, t) => a + (Number.isFinite(ms(t.endedAt) - ms(t.startedAt)) ? (ms(t.endedAt) - ms(t.startedAt)) / 1000 : 0), 0);
  let publishAt: number | null = null;
  if (lastPublish) {
    const first = publishes[0];
    const turn = log.turns.find((t) => t.turn === first.turn)!;
    publishAt = (ms(turn.startedAt) - ms(log.turns[0].startedAt) + first.t) / 1000;
  }
  if (!live) warnings.push("这是离线回放的日志：按预置路线调用工具，可以当作满分参考线。");

  const caseLabel = rule ? `${lot} → ${rule.tool} 腔体 ${rule.chamber}，${rule.from} 起${rule.to ? `、${rule.to} 止` : ""}` : `${lot ?? "（没有批次号）"} → 无预设根因`;
  return { file, model, live, prompt, caseLabel, calls, idealCalls, seconds, publishAt, sections, total, grade, warnings };
}

// ---------- 输出 ----------

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: number) => (s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
const green = paint(32);
const red = paint(31);
const yellow = paint(33);
const dim = paint(2);
const bold = paint(1);
const mark = (ok: boolean | "partial") => (ok === true ? green("✓") : ok === "partial" ? yellow("△") : red("✗"));

/** 终端里中文占两格，对齐要按显示宽度算 */
const width = (s: string) => [...s.replace(/\x1b\[\d+m/g, "")].reduce((a, c) => a + (/[ᄀ-￿]/.test(c) && !/[✓✗△→]/.test(c) ? 2 : 1), 0);
const pad = (s: string, n: number, right = false) => (right ? " ".repeat(Math.max(0, n - width(s))) + s : s + " ".repeat(Math.max(0, n - width(s))));

function printCard(r: Result) {
  const gradeColor = r.total >= 75 ? green : r.total >= 60 ? yellow : red;
  console.log(bold(`\n══ 成绩单：${path.basename(r.file)} ══`));
  console.log(`模型      ${r.live ? "在线" : "离线回放"} · ${r.model}`);
  console.log(`提问      ${r.prompt}`);
  console.log(`标准答案  ${r.caseLabel}`);
  const pub = r.publishAt !== null ? `，第 ${r.publishAt.toFixed(1)} 秒发布报告` : "，没有发布报告";
  console.log(`用时      ${r.seconds.toFixed(1)} 秒${pub}；工具调用 ${r.calls.length} 次${r.idealCalls ? `（回放 ${r.idealCalls} 次）` : ""}`);
  console.log(bold(`\n总分  ${gradeColor(`${r.total} / 100  ${r.grade}`)}`));

  for (const s of r.sections) {
    const score = s.score === null ? dim("不评") : `${fmt(s.score)} / ${s.max}`;
    console.log(bold(`\n${pad(s.name, 10)} ${score}`));
    for (const it of s.items) {
      const pts = it.max ? dim(` ${fmt(it.got)}/${it.max}`) : it.got < 0 ? red(` ${it.got}`) : "";
      console.log(`  ${mark(it.ok)} ${it.label}${pts}`);
    }
    for (const n of s.notes) console.log(dim(`    ${n}`));
  }

  console.log(bold("\n调用过程"));
  for (const c of r.calls) {
    const flags = c.flags.length ? " " + c.flags.map((f) => (f === "同工序对照" ? dim(`[${f}]`) : red(`[${f}]`))).join("") : "";
    console.log(`  ${pad(`#${c.n}`, 4)}${c.ok ? " " : red("✗")} ${pad(c.name, 24)}${dim(shortJson(c.input))}`);
    console.log(dim(`        → ${c.summary}`) + flags);
  }
  if (r.warnings.length) {
    console.log(bold("\n提醒"));
    for (const w of r.warnings) console.log(yellow(`  ! ${w}`));
  }
}

function printTable(rs: Result[]) {
  const cols = ["日志", "模型", "总分", ...rs[0].sections.map((s) => s.name), "调用", "用时"];
  const rows = rs.map((r) => [
    path.basename(r.file).replace(/^fagent-log-/, ""),
    r.live ? r.model : "离线回放",
    `${r.total} ${r.grade}`,
    ...r.sections.map((s) => (s.score === null ? "-" : `${fmt(s.score)}/${s.max}`)),
    String(r.calls.length),
    `${r.seconds.toFixed(0)}s`,
  ]);
  const w = cols.map((c, i) => Math.max(width(c), ...rows.map((row) => width(row[i]))));
  console.log(bold("\n══ 对比 ══"));
  console.log(cols.map((c, i) => pad(c, w[i], i >= 2)).join("  "));
  for (const row of rows) console.log(row.map((c, i) => pad(c, w[i], i >= 2)).join("  "));
}

async function main() {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const files = args.filter((a) => a !== "--json");
  if (!files.length) {
    console.error("用法：npm run eval:log <日志文件> [更多日志文件…] [--json]\n日志文件来自网页右上角「导出日志」。");
    process.exit(1);
  }
  const results: Result[] = [];
  for (const f of files) results.push(await evaluate(f));
  if (json) {
    console.log(JSON.stringify(results, null, 2));
    return;
  }
  for (const r of results) printCard(r);
  if (results.length > 1) printTable(results);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
