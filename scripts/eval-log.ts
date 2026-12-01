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
import { getLot } from "../src/lib/fab/wafers";
import { loadCorpus } from "../src/lib/rag/corpus";
import { Pool, findCites, lotSegments, maskIds, passDateIn, sameSection, checkSlotLists, tokenize, traceNumbers } from "../src/lib/agent/numbers";
import { ledgerFromMessages } from "../src/lib/agent/review";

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
  // usage 事件（每轮结束时一条）：token 用量和估算花费
  calls?: number;
  total?: number;
  cny?: number | null;
  incomplete?: boolean;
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
/** 离线回放走完整条调查路线用的工具调用次数（不算 load_skill），当作「理想路径」参考 */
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

/** 提问里的批次号：N3B421，或者只写了「421 批次」（补上前缀后确实有这个批次才算），和离线回放的认法一致 */
function lotsIn(prompt: string) {
  const ids = [...prompt.toUpperCase().matchAll(/N3B\d{3}/g)].map((m) => m[0]);
  if (!ids.length) for (const m of prompt.matchAll(/(?<![\w.])(\d{3})(?![\w.%])/g)) if (getLot(`N3B${m[1]}`)) ids.push(`N3B${m[1]}`);
  return [...new Set(ids)];
}

/**
 * 看提问里的批次落在哪条隐藏规则的影响范围里，就是哪道题。
 * 一次问了好几批、落在不同规则里时，认和报告 lot_ids 重合最多的那条（每个根因各出一份 8D，评的是最后发布的那份）。
 */
async function detectCase(prompt: string, reportIds: Set<string>) {
  const lots = lotsIn(prompt);
  const found: { lot: string; key: CaseKey; rule: Rule; truth: Exposure; overlap: number }[] = [];
  for (const lot of lots)
    for (const [key, rule] of Object.entries(HIDDEN_RULES) as [CaseKey, Rule][]) {
      const truth = await exposure(rule.tool, rule.chamber, rule.from, rule.to);
      if (truth?.lots.some((l) => l.lotId === lot)) found.push({ lot, key, rule, truth, overlap: truth.lots.filter((l) => reportIds.has(l.lotId)).length });
    }
  const best = found.reduce<(typeof found)[number] | null>((a, x) => (!a || x.overlap > a.overlap ? x : a), null);
  return best ?? { lot: lots[0] ?? null, key: null, rule: null, truth: null };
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
  /** 所有轮加起来的 token 和花费；日志里没有 usage 事件（旧日志）时为 null，cny 为 null 表示有一轮没单价 */
  cost: { tokens: number; cny: number | null; incomplete: boolean } | null;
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

  // 重跑每次成功的数据工具调用：拿到完整返回当数字池，顺便核对数据有没有变过
  const reruns = new Map<number, unknown>();
  for (const c of calls) {
    if (!c.ok || c.name === "search_fa_knowledge" || c.name === "publish_8d_report" || c.name === "load_skill") continue;
    const r = await runTool(c.name, c.input);
    if (!r.ok) {
      warnings.push(`#${c.n} ${c.name} 重跑失败：${r.message}（日志里是成功的，数据可能变过）`);
      continue;
    }
    reruns.set(c.n, r.output.forModel);
    if (r.output.summary !== c.summary) warnings.push(`#${c.n} ${c.name} 重跑结果和日志不一致（数据可能变过）：日志「${c.summary}」，现在「${r.output.summary}」`);
  }

  // 被发布前自检退回的调用（view 是 review）不算发布
  const isPublished = (c: Call) => c.name === "publish_8d_report" && c.ok && (c.view as { kind?: string } | undefined)?.kind === "report";
  const publishes = calls.filter(isPublished);
  const rejected = calls.filter((c) => c.name === "publish_8d_report" && c.ok && !isPublished(c));
  const lastPublish = publishes.at(-1);
  const report = (lastPublish?.input ?? null) as ReportInput | null;
  // 评的是最后发布的那份报告，所以按发布它的那一轮的提问认题；那一轮没写批次号（「把刚才的报告改一下再发」）就往前找
  const askedAt = lastPublish?.turn ?? 0;
  const prompt =
    log.turns
      .filter((t) => t.turn <= askedAt)
      .reverse()
      .find((t) => lotsIn(t.prompt).length)?.prompt ?? log.turns[0].prompt;
  const { lot, key: caseKey, rule, truth } = await detectCase(prompt, new Set((report?.lot_ids ?? []).map((x) => x.trim().toUpperCase())));
  // 没有预设根因的批次（正常批次、知识问题）不发 8D 才是对的：数字、引用两项没有报告可评，不算 0 分
  const noReportNeeded = !rule && !publishes.length;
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

      // 查过好几个腔体时，认查对腔体的那几次；一次都没查对才看最后一次。
      // 对的腔体查过好几次（比如放宽日期找对照组），和自检一样认 lot_ids 能完整覆盖的那次里批次最多的，都覆盖不了才认最后一次
      const exps = calls.filter((c) => c.name === "find_exposed_lots" && c.ok);
      const right = exps.filter((c) => str(c.input.tool_id) === rule.tool && str(c.input.chamber) === rule.chamber);
      const reportIds = new Set((report?.lot_ids ?? []).map((x) => x.toUpperCase()));
      const lotsOf = (c: (typeof exps)[number]) => (reruns.get(c.n) as Exposure | undefined)?.lots ?? [];
      const covered = right.filter((c) => lotsOf(c).every((l) => reportIds.has(l.lotId)));
      const exp = covered.reduce<(typeof exps)[number] | undefined>((a, c) => (!a || lotsOf(c).length >= lotsOf(a).length ? c : a), undefined) ?? right.at(-1) ?? exps.at(-1);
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
      // 逐批：片号、过站日期，切段和解析都和发布前自检用同一套（lotSegments / checkSlotLists / passDateIn）
      for (const line of report?.d3_containment ?? []) {
        for (const { id, seg } of lotSegments(line)) {
          const l = truth.lots.find((x) => x.lotId === id);
          if (!l) continue;
          for (const { miss, more: extra } of checkSlotLists(seg, [l.slots])) {
            const diff = [miss.length ? `漏 #${miss.join("、#")}` : "", extra.length ? `多 #${extra.join("、#")}` : ""].filter(Boolean).join("，");
            checks.push({ ok: !diff, what: `${id} 片号${diff ? `（${diff}）` : ""}` });
          }
          const near = passDateIn(seg);
          if (near) checks.push({ ok: near.key === toMMDD(l.date), what: `${id} 日期 ${near.raw}（应为 ${l.date}）` });
        }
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
      if (c.name !== "publish_8d_report" && c.name !== "load_skill") pool.walk(c.view);
    }
    // 模型实际看到的工具返回（和发布前自检用的是同一个账本）；技能手册是写法规范不是数据，不算数字来源
    for (const c of ledgerFromMessages(log.modelHistory ?? []).calls) if (c.name !== "publish_8d_report" && c.name !== "load_skill") pool.walk(c.output);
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
      const r = traceNumbers(text, pool);
      total += r.total;
      traced += r.traced;
      const fmtAt = (x: { raw: string; context: string }) => `${x.raw}  ${where}：${x.context}`;
      derived.push(...r.derived.map(fmtAt));
      hedged.push(...r.hedged.map(fmtAt));
      untraced.push(...r.untraced.map(fmtAt));
    }
    // 编一个数就是编，不按比例摊薄：每个找不到来源的数扣 2 分；推算出来的、注明是推断的不扣
    const pass = traced + derived.length + hedged.length;
    s.score = report ? Math.max(0, 20 - 2 * untraced.length) : noReportNeeded ? null : 0;
    if (noReportNeeded) s.notes.push("没有预设根因、也没发布 8D（正确做法），本项不评。");
    else s.items.push({
      ok: !total ? false : untraced.length ? (pass ? "partial" : false) : true,
      label: !report ? "没有报告" : `报告里 ${total} 个数字 / 日期：原值 ${traced}，推算 ${derived.length}，已标注推断 ${hedged.length}，找不到来源 ${untraced.length}`,
      got: s.score ?? 0,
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

    const scope = report ? [report.title, report.d2_problem, ...(report.d3_containment ?? []), report.d4_root_cause, ...(report.evidence ?? []), ...(report.d5_corrective ?? []), ...(report.d7_preventive ?? [])].join("\n") : "";
    const cites = findCites(`${scope}\n${assistantText}`);

    let got = 0;
    const lines: { ok: boolean | "partial"; text: string }[] = [];
    for (const { doc, section } of cites) {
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
    s.score = cites.length ? round1((15 * got) / cites.length) : noReportNeeded ? null : 0;
    if (noReportNeeded) s.notes.push("没有预设根因、也没发布 8D（正确做法），本项不评。");
    else s.items.push({
      ok: !cites.length ? false : got === cites.length ? true : got ? "partial" : false,
      label: cites.length ? `引用 ${cites.length} 处，有效 ${fmt(got)} 处` : "没有引用任何知识库文档",
      got: s.score ?? 0,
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
    const targets = new Map<string, Call>();
    const splits = new Set<string>(); // 每个量测目标用过的 split_date
    const deduct = (n: number, why: string) => {
      s.score! -= n;
      s.items.push({ ok: false, label: why, got: -n, max: 0 });
    };
    // 坏片都出在同一批时，共性分析里好几个腔体会并列包下全部坏片（坏片数和第一名相同、其他腔体坏片率为 0），
    // 统计上分不开，提示词要求按排名逐个查设备日志排除，所以查这些腔体不算偏题
    const tied = new Set<string>();
    for (const c of calls) {
      if (c.name !== "commonality_analysis") continue;
      const rk = (reruns.get(c.n) as { ranking?: { tool: string; badWafers: number; othersBadRate: number }[] } | undefined)?.ranking ?? [];
      if (rk[0]?.othersBadRate === 0) for (const x of rk) if (x.badWafers === rk[0].badWafers && x.othersBadRate === 0) tied.add(x.tool.toUpperCase());
    }
    let publishSeen = 0;
    for (const c of calls) {
      if (!c.ok) {
        c.flags.push("报错");
        deduct(2, `#${c.n} ${c.name} 报错：${c.summary}`);
        continue;
      }
      if (c.name === "publish_8d_report") {
        // 被自检退回、改完再发，是自检在起作用，不算重复发布
        if (isPublished(c) && ++publishSeen > 1) {
          c.flags.push("重复发布");
          deduct(2, `#${c.n} 又发布了一次 8D 报告`);
        }
        continue;
      }
      const k = `${c.name}${stable(c.input)}`;
      const tk = target(c);
      const split = c.name === "query_inline_metrology" && c.input.split_date ? `${tk}@${str(c.input.split_date)}` : null;
      if (exact.has(k)) {
        c.flags.push("完全重复");
        deduct(2, `#${c.n} ${c.name} 和之前的调用参数完全一样`);
      } else if (split && !splits.has(split) && targets.has(`${c.name}:${tk}`)) {
        // 换了一个没用过的 split_date：问的是新问题（比如查到换件日期后，看换件前后有没有变好），提示词允许，不扣分
        c.flags.push("换分界重查");
      } else if (tk !== null && targets.has(`${c.name}:${tk}`)) {
        c.flags.push("同目标重查");
        const prev = targets.get(`${c.name}:${tk}`)!;
        const keys = [...new Set([...Object.keys(prev.input), ...Object.keys(c.input)])];
        const changed = keys.filter((x) => stable(prev.input[x]) !== stable(c.input[x]));
        deduct(1, `#${c.n} ${c.name} 又查了 ${tk}（#${prev.n} 查过，只改了 ${changed.join("、") || "参数"}）`);
      }
      exact.add(k);
      if (split) splits.add(split);
      if (tk !== null && !targets.has(`${c.name}:${tk}`)) targets.set(`${c.name}:${tk}`, c);

      if (rootStep && (c.name === "query_equipment_log" || c.name === "query_inline_metrology") && c.input.tool_id) {
        const f = findTool(str(c.input.tool_id));
        if (f && f.step.id !== rootStep && tied.has(str(c.input.tool_id))) c.flags.push("共性并列排查");
        else if (f && f.step.id !== rootStep) {
          c.flags.push("偏题");
          deduct(1, `#${c.n} 去查了 ${str(c.input.tool_id)}（${f.step.id} ${f.step.name}），和根因工序无关`);
        } else if (f && str(c.input.tool_id) !== rule!.tool) c.flags.push("同工序对照");
      }
    }
    if (noReportNeeded && lot && getLot(lot)?.yield != null && !calls.some((c) => c.name === "analyze_wafer_maps" && c.ok && str(c.input.lot_id) === lot))
      deduct(3, `没用 analyze_wafer_maps 看 ${lot} 的晶圆图就下了「正常」的结论`);
    // 加载技能是读手册、不是查数据，不算进调用次数（旧日志没有这一步，这样新旧日志能比）
    const work = calls.filter((c) => c.name !== "load_skill");
    if (idealCalls && work.length > 2 * idealCalls) deduct(2, `工具调用 ${work.length} 次，超过离线回放（${idealCalls} 次）的两倍`);
    if (!s.items.length) s.items.push({ ok: true, label: "没有报错、重复或偏题的调用", got: 0, max: 0 });
    s.score = Math.max(0, s.score!);
    if (idealCalls) s.notes.push(`工具调用 ${work.length} 次（不算加载技能），离线回放的标准路线是 ${idealCalls} 次`);
    const skills = calls.filter((c) => c.name === "load_skill" && c.ok).map((c) => String(c.input.name));
    s.notes.push(skills.length ? `加载了技能：${skills.join(" → ")}` : "没有加载技能（旧日志，或模型跳过了这一步）");
    if (rejected.length) s.notes.push(`发布前自检退回了 ${rejected.length} 次（不扣分）：${rejected.map((c) => `#${c.n} ${c.summary}`).join("；")}`);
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
  const usages = log.turns.flatMap((t) => t.events.filter((e) => e.type === "usage"));
  const cost = live && usages.length
    ? {
        tokens: usages.reduce((a, u) => a + (u.total ?? 0), 0),
        cny: usages.every((u) => typeof u.cny === "number") ? usages.reduce((a, u) => a + (u.cny ?? 0), 0) : null,
        incomplete: usages.length < log.turns.length || usages.some((u) => u.incomplete),
      }
    : null;
  return { file, model, live, prompt, caseLabel, calls, idealCalls, seconds, cost, publishAt, sections, total, grade, warnings };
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
  const skillCalls = r.calls.filter((c) => c.name === "load_skill").length;
  console.log(
    `用时      ${r.seconds.toFixed(1)} 秒${pub}；工具调用 ${r.calls.length - skillCalls} 次${skillCalls ? `＋加载技能 ${skillCalls} 次` : ""}${r.idealCalls ? `（回放 ${r.idealCalls} 次）` : ""}`,
  );
  if (r.cost) console.log(`花费      ${costText(r.cost)}${r.cost.incomplete ? dim("（有一轮中途停止或没记用量，只算「至少」）") : ""}`);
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

const yuan = (x: number) => `¥${x.toFixed(x >= 1 ? 2 : x >= 0.01 ? 3 : 4)}`;
const costText = (c: NonNullable<Result["cost"]>) => `${c.tokens.toLocaleString("en-US")} token${c.cny === null ? "（没有单价）" : `，约 ${yuan(c.cny)}`}`;

function printTable(rs: Result[]) {
  const cols = ["日志", "模型", "总分", ...rs[0].sections.map((s) => s.name), "调用", "用时", "花费"];
  const rows = rs.map((r) => [
    path.basename(r.file).replace(/^fagent-log-/, ""),
    r.live ? r.model : "离线回放",
    `${r.total} ${r.grade}`,
    ...r.sections.map((s) => (s.score === null ? "-" : `${fmt(s.score)}/${s.max}`)),
    String(r.calls.filter((c) => c.name !== "load_skill").length),
    `${r.seconds.toFixed(0)}s`,
    !r.cost ? "-" : r.cost.cny === null ? `${Math.round(r.cost.tokens / 1000)}k tok` : yuan(r.cost.cny),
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
