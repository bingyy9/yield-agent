// 发布前自检：publish_8d_report 真正发布之前，拿报告和「本次对话里工具实际返回过的东西」对一遍账。
// 查三件事：① 批次和 find_exposed_lots 对不上 ② 引用了知识库里不存在 / 没读过的章节 ③ 写了工具从没返回过的数字。
// 发现问题不直接发布，而是把问题清单当作工具结果还给模型，让它改完再发（最多退回 MAX_REVIEW_ROUNDS 次）。
import { getDocument } from "../rag/search";
import { Pool, checkSlotLists, findCites, lotSegments, maskIds, passDateIn, sameSection, sentences, tokenize, traceNumbers } from "./numbers";
import type { ReviewIssue } from "./types";

/** 最多退回几次。到了上限还没改好就照常发布，没改完的问题附在报告上给人看，免得模型反复改个没完 */
export const MAX_REVIEW_ROUNDS = 2;

// ---------- 账本：这次对话里调用过哪些工具、拿到了什么 ----------

export interface LedgerCall {
  name: string;
  input: unknown;
  /** 模型看到的工具返回（forModel），解析成对象；报错时是错误信息 */
  output: unknown;
  ok: boolean;
}
export interface Ledger {
  calls: LedgerCall[];
  /** 用户说过的话：提问里的数字也算有来源 */
  texts: string[];
}

const parse = (s: unknown) => {
  if (typeof s !== "string") return s;
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
};

/**
 * 从发给模型的对话记录里还原账本。两种格式都认：
 * - Claude：assistant 消息里的 tool_use 块 + user 消息里的 tool_result 块
 * - DeepSeek / 通义（OpenAI 格式）：assistant 消息的 tool_calls + role:"tool" 消息
 */
export function ledgerFromMessages(messages: unknown[]): Ledger {
  const calls: LedgerCall[] = [];
  const texts: string[] = [];
  const byId = new Map<string, LedgerCall>();
  const add = (id: string, name: string, input: unknown) => {
    const c: LedgerCall = { name, input, output: undefined, ok: false };
    calls.push(c);
    byId.set(id, c);
  };
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    const msg = m as { role?: string; content?: unknown; tool_calls?: unknown; tool_call_id?: string };
    const blocks = Array.isArray(msg.content) ? (msg.content as Record<string, unknown>[]) : [];
    if (msg.role === "assistant") {
      for (const b of blocks) if (b?.type === "tool_use") add(String(b.id), String(b.name), b.input);
      if (Array.isArray(msg.tool_calls))
        for (const tc of msg.tool_calls as { id: string; function?: { name?: string; arguments?: string } }[])
          add(tc.id, tc.function?.name ?? "", parse(tc.function?.arguments ?? "{}"));
    } else if (msg.role === "tool") {
      const c = byId.get(msg.tool_call_id ?? "");
      if (!c) continue;
      c.output = parse(msg.content);
      c.ok = !(c.output && typeof c.output === "object" && "error" in c.output);
    } else if (msg.role === "user") {
      if (typeof msg.content === "string") texts.push(msg.content);
      for (const b of blocks) {
        if (b?.type === "text" && typeof b.text === "string") texts.push(b.text);
        if (b?.type !== "tool_result") continue;
        const c = byId.get(String(b.tool_use_id));
        if (!c) continue;
        const content = Array.isArray(b.content) ? (b.content as { text?: string }[]).map((x) => x?.text ?? "").join("") : b.content;
        c.output = parse(content);
        c.ok = !b.is_error;
      }
    }
  }
  return { calls, texts };
}

/** 上一次真正发布之后，已经被自检退回了几次 */
export function rejectionsSoFar(ledger: Ledger) {
  let n = 0;
  for (const c of ledger.calls) {
    if (c.name !== "publish_8d_report" || !c.ok) continue;
    const published = (c.output as { published?: boolean } | undefined)?.published;
    if (published === true) n = 0;
    else if (published === false) n++;
  }
  return n;
}

// ---------- 自检 ----------

export interface ReportDraft {
  title: string;
  lot_ids: string[];
  d2_problem: string;
  d3_containment: string[];
  d4_root_cause: string;
  evidence: string[];
  d5_corrective: string[];
  d7_preventive: string[];
}

interface ExposedLot {
  lotId: string;
  status: string;
  date: string;
  slots: number[];
}
interface Exposure {
  tool: string;
  chamber: string;
  since: string;
  until: string | null;
  lots: ExposedLot[];
  totals: { lots: number; wafers: number; wipLots: number; wipWafers: number };
}

const lotIdsIn = (s: string) => [...new Set([...s.toUpperCase().matchAll(/N3B\d{3}/g)].map((m) => m[0]))];
const mmdd = (iso: string) => iso.slice(5, 10);
const slotText = (xs: number[]) => xs.map((x) => `#${x}`).join("、");

export function reviewReport(r: ReportDraft, ledger: Ledger): ReviewIssue[] {
  const ok = ledger.calls.filter((c) => c.ok && c.name !== "publish_8d_report");
  const asked = lotIdsIn(ledger.texts.at(-1) ?? ""); // 只看最近一次提问，追问时不拿上一轮的批次来要求
  const issues = [...checkLots(r, ok, asked), ...checkCites(r, ok), ...checkNumbers(r, ok, ledger.texts)];
  const seen = new Set<string>();
  return issues.filter((x) => !seen.has(x.text) && !!seen.add(x.text));
}

// ① 批次：lot_ids、D3 / 证据里的批数、片数、片号、过站日期，都要和 find_exposed_lots 一致。
// 同一腔体查过好几次（换了 since / until，或者为了找对照组放宽日期）时，认 lot_ids 能完整覆盖的那次里批次最多的；
// 一次都覆盖不了才认最近一次。不能死认最后一次：模型查完正确范围后再放宽日期看对照组，lot_ids 不该被逼着把对照组也算进来。
// 报告里点名了哪几个腔体就核对哪几个（一份报告可能同时处理两个腔体，lot_ids 是它们的并集）
function exposuresFor(r: ReportDraft, calls: LedgerCall[]): Exposure[] {
  const ids = new Set(r.lot_ids.map((x) => x.trim().toUpperCase()));
  const byKey = new Map<string, Exposure[]>();
  for (const c of calls) {
    const e = c.name === "find_exposed_lots" ? (c.output as Exposure | undefined) : undefined;
    if (!e?.lots) continue;
    const key = `${e.tool} ${e.chamber}`.toUpperCase();
    const prev = byKey.get(key) ?? [];
    byKey.delete(key); // 重新插入，让 Map 的顺序 = 最后一次查询的先后
    byKey.set(key, [...prev, e]);
  }
  const pick = (es: Exposure[]) =>
    es.filter((e) => e.lots.every((l) => ids.has(l.lotId))).reduce<Exposure | null>((a, e) => (!a || e.lots.length >= a.lots.length ? e : a), null) ?? es.at(-1)!;
  const all = [...byKey.values()].map(pick);
  if (all.length <= 1) return all;
  const text = [r.title, r.d2_problem, r.d4_root_cause, ...r.d3_containment].join("\n").toUpperCase();
  const esc = (s: string) => s.toUpperCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // 「ETCH-07 C」「ETCH-07 腔体 C」「CMP-03 抛光头部 H2」都算点名
  const named = all.filter((e) => new RegExp(`${esc(e.tool)}[^\\dA-Z\\n。；]{0,6}${esc(e.chamber)}(?![A-Z0-9])`).test(text));
  if (named.length) return named;
  const byTool = all.filter((e) => text.includes(e.tool.toUpperCase()));
  return byTool.length ? byTool : [all.at(-1)!];
}

function checkLots(r: ReportDraft, calls: LedgerCall[], asked: string[]): ReviewIssue[] {
  const out: ReviewIssue[] = [];
  const add = (text: string) => out.push({ kind: "lots", text });
  const exps = exposuresFor(r, calls);
  if (!exps.length) {
    // 确实没有设备根因、不需要围堵的报告，D3 里写明了就不拦
    if (!/无需围堵|不需要围堵|无需扣留|不涉及围堵/.test(r.d3_containment.join("\n")))
      add("还没有调用 find_exposed_lots 查影响范围，lot_ids 和 D3 围堵无从核对。先查清受影响的批次和片号再发布；如果这次确实不需要围堵，在 D3 里写明原因。");
    return out;
  }
  const label = (e: Exposure) => `${e.tool} ${e.chamber}，since ${e.since}${e.until ? `，until ${e.until}` : ""}`;
  const src = `find_exposed_lots（${exps.map(label).join("；")}）`;
  // 同一批次可能在两个腔体的结果里都出现（不同工序、不同片号），核对时任一条对上就算对
  const byId = new Map<string, ExposedLot[]>();
  for (const e of exps) for (const l of e.lots) byId.set(l.lotId, [...(byId.get(l.lotId) ?? []), l]);
  const lots = [...byId.values()].map((ls) => ls[0]);
  const wip = lots.filter((l) => l.status === "在制");
  const sum = (ls: ExposedLot[]) => ls.reduce((a, l) => a + l.slots.length, 0);

  // lot_ids 要和查出来的批次一模一样
  const ids = new Set(r.lot_ids.map((x) => x.trim().toUpperCase()));
  const missing = lots.map((l) => l.lotId).filter((x) => !ids.has(x));
  const extra = [...ids].filter((x) => !byId.has(x));
  if (missing.length || extra.length)
    add(
      `lot_ids 和 ${src} 查出的 ${lots.length} 个批次对不上：${[missing.length ? `缺 ${missing.join("、")}` : "", extra.length ? `多 ${extra.join("、")}` : ""].filter(Boolean).join("；")}。lot_ids 应列出全部受影响批次；如果有批次其实不该算进来，说明查询的起止日期不对，用正确的 since / until 重新查一次 find_exposed_lots。` +
        (extra.some((x) => asked.includes(x))
          ? `注意 ${extra.filter((x) => asked.includes(x)).join("、")} 是用户问的批次，不要把它从 lot_ids 删掉：它不在上面的结果里，说明还没对它的可疑腔体查影响范围，补查一次 find_exposed_lots。`
          : ""),
    );
  // 用户问的批次，报告的问题描述里至少要提到
  const head = `${r.title}\n${r.d2_problem}`.toUpperCase();
  const ignored = asked.filter((x) => !head.includes(x));
  if (ignored.length) add(`用户问的是 ${ignored.join("、")}，但报告标题和 D2 问题描述里都没有它。8D 要回答用户的问题；调查中发现的其他批次的问题，在总结里提一句、建议另开调查即可。`);

  // 在制批次都要在 D3 里有处置
  const d3All = r.d3_containment.join("\n").toUpperCase();
  const unhandled = wip.filter((l) => !d3All.includes(l.lotId));
  if (unhandled.length) add(`在制批次 ${unhandled.map((l) => l.lotId).join("、")} 在 ${src} 的结果里，但 D3 没写怎么处置（扣留、加测等）。`);

  // 只核对讲影响范围的句子：D3 全部，证据里提到 find_exposed_lots / 影响范围 / 扣留的那几条
  const fields: [string, string][] = [
    ...r.d3_containment.map((x, i) => [`D3 第 ${i + 1} 条`, x] as [string, string]),
    ...r.evidence.map((x, i) => [`证据第 ${i + 1} 条`, x] as [string, string]).filter(([, x]) => /find_exposed_lots|影响范围|暴露|围堵|扣留/.test(x)),
  ];
  const tally = (ls: ExposedLot[]) => {
    const w = ls.filter((l) => l.status === "在制");
    const t = ls.filter((l) => l.status !== "在制");
    return { all: ls, wip: w, tested: t };
  };
  const groups = [...exps.map((e) => tally(e.lots)), ...(exps.length > 1 ? [tally(lots)] : [])];
  const pairs = groups.flatMap((g) => [
    { lots: g.all.length, wafers: sum(g.all) },
    { lots: g.wip.length, wafers: sum(g.wip) },
    { lots: g.tested.length, wafers: sum(g.tested) },
  ]);
  const facts = exps
    .map((e, i) => {
      const g = groups[i];
      return `find_exposed_lots（${label(e)}）的结果是共 ${g.all.length} 批 ${sum(g.all)} 片，其中已测 ${g.tested.length} 批 ${sum(g.tested)} 片、在制 ${g.wip.length} 批 ${sum(g.wip)} 片`;
    })
    .join("；");
  const Q = "已测|已过\\s*CP|CP\\s*完成|已完成\\s*CP|在制";

  for (const [where, text] of fields) {
    const masked = maskIds(text); // 批次号 N3B421 里的 421 不是批数
    // 数量后面紧跟着括号或冒号列出的批次，个数要对得上：「4 个已测批次（列了 5 个）」
    const listAfter = (end: number, n: number, phrase: string) => {
      const rest = text.slice(end);
      const m = rest.match(/^\s*[（(]([^）)]*)[）)]/) ?? rest.match(/^\s*[：:]([^。；;\n]*)/);
      const listed = m ? lotIdsIn(m[1]) : [];
      if (listed.length && listed.length !== n) add(`${where}「${phrase}」后面列了 ${listed.length} 个批次（${listed.join("、")}），和写的 ${n} 批对不上。`);
    };
    const pairAt = new Set<number>();
    for (const m of masked.matchAll(/(\d+)\s*批[^\d。；;\n]{0,12}?(\d+)\s*片/g)) {
      pairAt.add(m.index!);
      const [n, w] = [+m[1], +m[2]];
      const phrase = text.slice(m.index!, m.index! + m[0].length);
      if (!pairs.some((p) => p.lots === n && p.wafers === w)) add(`${where}「${phrase}」：${facts}，这个批数 / 片数对不上。`);
      listAfter(m.index! + m[0].length, n, phrase);
    }
    // 单独的批数：带了「已测 / 在制」或「共」的才核对，免得把「其余 3 批」之类的说法也拦下
    for (const m of masked.matchAll(new RegExp(`(?:(共|合计|总计)\\s*|(${Q})\\s*)?(\\d+)\\s*个?\\s*(${Q})?的?\\s*批次?`, "g"))) {
      const numAt = m.index! + m[0].indexOf(m[3]);
      if ([...pairAt].some((i) => i === numAt)) continue;
      const q = m[2] ?? m[4] ?? "";
      if (!q && !m[1]) continue;
      const n = +m[3];
      const phrase = text.slice(m.index!, m.index! + m[0].length).trim();
      const want = groups.map((g) => (/在制/.test(q) ? g.wip : q ? g.tested : g.all).length);
      if (!want.includes(n)) add(`${where}「${phrase}」：${facts}，批数对不上。`);
      listAfter(m.index! + m[0].length, n, phrase);
    }

    // 「自 10-14 复机以来」：句子里列出的批次不能早于这个日期
    for (const s of sentences(text)) {
      for (const m of s.matchAll(/(?:自|从)\s*((?:20\d{2}[-/.年])?\d{1,2}[-/.月]\d{1,2}日?)[^。；;\n]{0,16}?(?:起|以来|之后|以后)/g)) {
        const key = tokenize(m[1]).find((t) => t.kind === "date")?.key;
        if (!key) continue;
        const early = lotIdsIn(s)
          .map((id) => byId.get(id))
          .filter((ls): ls is ExposedLot[] => !!ls && ls.every((l) => mmdd(l.date) < key))
          .map((ls) => ls[0]);
        if (early.length)
          add(
            `${where}写「${m[0]}」，但列出的 ${early.map((l) => `${l.lotId}（${l.date} 过站）`).join("、")} 在这个日期之前。要么这几批不该算进来，要么日期写错了；如果是 find_exposed_lots 的 since 设早了，用正确的 since 重查后再对齐 lot_ids 和 D3。`,
          );
      }
    }

    // 逐批：从批次号到下一个批次号（或句末）这一段里写的片号、过站日期
    for (const { id, seg } of lotSegments(text)) {
      const ls = byId.get(id);
      if (!ls) continue;
      for (const { slots: got, total, ok, want, miss, more } of checkSlotLists(seg, ls.map((l) => l.slots))) {
        if (!ok)
          add(`${where} ${id} 的片号和 ${src} 不一致：${[miss.length ? `漏 ${slotText(miss)}` : "", more.length ? `多 ${slotText(more)}` : ""].filter(Boolean).join("，")}（应为 ${slotText(want)}，共 ${want.length} 片）。`);
        if (total !== null && total !== got.length) add(`${where} ${id} 列了 ${got.length} 个片号，却写「共 ${total} 片」。`);
      }
      const t = passDateIn(seg);
      if (t && !ls.some((l) => t.key === mmdd(l.date))) add(`${where} ${id} 的日期写成「${t.raw}」，${src} 里它的过站日期是 ${ls.map((l) => l.date).join(" / ")}。`);
    }
  }
  return out;
}

// ② 引用：文档和章节要存在，而且是这次检索命中过、或整篇读过的
function checkCites(r: ReportDraft, calls: LedgerCall[]): ReviewIssue[] {
  const out: ReviewIssue[] = [];
  const hitSections = new Map<string, string[]>();
  const readDocs = new Set<string>();
  const seenText: string[] = [];
  for (const c of calls) {
    const o = c.output as { hits?: { cite?: string; text?: string }[]; id?: string; sections?: { text: string }[] } | undefined;
    if (c.name === "search_fa_knowledge")
      for (const h of o?.hits ?? []) {
        const m = h.cite?.match(/\[?([^\s§\]]+)\s*§\s*([^\]]+)\]?/);
        if (m) hitSections.set(m[1], [...(hitSections.get(m[1]) ?? []), m[2].trim()]);
        if (h.text) seenText.push(h.text);
      }
    if (c.name === "read_kb_document" && o?.id) {
      readDocs.add(o.id);
      seenText.push(...(o.sections ?? []).map((s) => s.text));
    }
  }
  const seen = seenText.join("\n");
  const all = [r.title, r.d2_problem, ...r.d3_containment, r.d4_root_cause, ...r.evidence, ...r.d5_corrective, ...r.d7_preventive].join("\n");
  for (const { doc, section } of findCites(all)) {
    const label = section ? `${doc} §${section}` : doc;
    const d = getDocument(doc);
    if (!d) {
      out.push({ kind: "cite", text: `引用「${label}」：知识库里没有 ${doc} 这篇文档。只能引用本次检索到或读过的文档。` });
      continue;
    }
    if (section && !d.sections.some((x) => sameSection(section, x.heading))) {
      out.push({ kind: "cite", text: `引用「${label}」：${doc} 里没有这个章节，现有章节：${d.sections.map((x) => x.heading).join(" / ")}。` });
      continue;
    }
    if (readDocs.has(doc)) continue;
    const hits = hitSections.get(doc);
    if (section ? (hits ?? []).some((h) => sameSection(section, h)) : hits || seen.includes(doc)) continue;
    out.push({
      kind: "cite",
      text: section
        ? `引用「${label}」：本次检索没有返回这一章节，也没读过 ${doc} 全文，属于凭印象引用。先用 read_kb_document 读 ${doc} 核对原文，或改引已经检索到的章节。`
        : `提到「${doc}」：本次没有检索到也没读过这篇文档。先用 search_fa_knowledge 或 read_kb_document 核对，或者删掉。`,
    });
  }
  return out;
}

/** 数字问题最多列几条：太多了模型反而抓不住重点 */
const MAX_NUMBER_ISSUES = 8;

// ③ 数字：D2 / D3 / D4 / 证据里的数字、日期要能在工具返回里找到原值，或由同一句的数算出，或已注明是推断。
// D5 / D7 是行动计划，里面的目标值、阈值是新定的，不核对。
function checkNumbers(r: ReportDraft, calls: LedgerCall[], texts: string[]): ReviewIssue[] {
  const pool = new Pool();
  for (const c of calls) pool.walk(c.output);
  for (const t of texts) pool.addText(t);
  const fields: [string, string][] = [
    ["标题", r.title],
    ["D2", r.d2_problem],
    ...r.d3_containment.map((x, i) => [`D3 第 ${i + 1} 条`, x] as [string, string]),
    ["D4", r.d4_root_cause],
    ...r.evidence.map((x, i) => [`证据第 ${i + 1} 条`, x] as [string, string]),
  ];
  const out: ReviewIssue[] = [];
  for (const [where, text] of fields)
    for (const u of traceNumbers(text, pool).untraced) out.push({ kind: "number", text: `${where}的「${u.raw}」在本次工具返回里找不到原值，也不能由同一句里的数直接算出：${u.context}` });
  if (out.length > MAX_NUMBER_ISSUES) {
    const more = out.length - MAX_NUMBER_ISSUES;
    out.length = MAX_NUMBER_ISSUES;
    out.push({ kind: "number", text: `另外还有 ${more} 个数字也找不到来源，改的时候一并核对。` });
  }
  return out;
}
