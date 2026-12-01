// Agent 工具：每个工具对模拟 fab 数据做真实计算，返回给模型的精简 JSON（forModel）和给界面的视图（view）。
import { sci } from "../sci";
import { z } from "zod";
import {
  baselineBinRates,
  binPareto,
  classifyWafer,
  commonality,
  radialProfile,
  stackedMap,
} from "../fab/analysis";
import { BASELINE_YIELD, BINS, BinId, FAIL_BINS, ROUTE, STEP_BY_ID, TODAY, findTool } from "../fab/core";
import { queryEvents } from "../fab/equipment";
import { MetrologyParam, PARAM_META, queryMetrology } from "../fab/metrology";
import { Lot, Wafer, allLots, getLot, testedLots } from "../fab/wafers";
import { getDocument, listDocuments, searchKnowledge } from "../rag/search";
import type { KbDocType } from "../rag/types";
import { getSkill, listSkills } from "./skills";
import { blocksPublish, lastRejectedIssues, type Ledger, MAX_REVIEW_ROUNDS, rejectionsSoFar, reviewReport } from "./review";
import type { Report8D, ToolView } from "./types";

/** 工具运行时能拿到的上下文：本次对话的账本（调用过哪些工具、拿到了什么），发布前自检要用 */
export interface ToolContext {
  ledger: () => Ledger;
}

export interface ToolOutput {
  forModel: unknown;
  view?: ToolView;
  summary: string;
}

class ToolError extends Error {}

const pct = (x: number, d = 1) => `${(x * 100).toFixed(d)}%`;
const stepName = (id: string) => STEP_BY_ID[id]?.name ?? id;
const binIdSchema = z.coerce.number().int().min(3).max(8);
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "日期格式应为 YYYY-MM-DD");

function requireTestedLot(id: string) {
  const lot = getLot(id);
  if (!lot) throw new ToolError(`找不到批次 ${id}。可用 list_lots 查看批次清单。`);
  if (!lot.binCounts) throw new ToolError(`批次 ${lot.id} 仍在制（当前完成到 ${stepName(lot.currentStep)}），还没有 CP 测试数据。`);
  return lot;
}

// 批次在每道已完成工序的过站记录：同一批次同一天过站，片子分在不同腔体
function lotRoute(lot: Lot) {
  return ROUTE.filter((step) => lot.wafers[0].route[step.id]).map((step) => {
    const chambers: Record<string, number[]> = {};
    for (const w of lot.wafers) (chambers[w.route[step.id].chamber] ??= []).push(w.slot);
    const first = lot.wafers[0].route[step.id];
    return { step: `${step.id} ${step.name}`, tool: first.tool, date: first.date, chambers };
  });
}

function focusRate(w: Wafer, bin: BinId) {
  let n = 0;
  for (const b of w.bins!) if (b === bin) n++;
  return n / w.bins!.length;
}

// ---------- 工具定义 ----------

const listLots = {
  name: "list_lots",
  description:
    "列出 D1b LPDDR5 16Gb 产品近期所有批次：状态（CP 完成 / 在制）、投片日、CP 日期、当前完成工序、批次良率。用于先掌握全局，找出良率异常的批次。注意投片日不是各工序的过站日，过站日期和腔体用 get_lot_summary 查。",
  schema: z.object({
    status: z.enum(["全部", "CP 完成", "在制"]).optional().describe("按状态筛选，默认全部"),
  }),
  run({ status }: { status?: "全部" | "CP 完成" | "在制" }): ToolOutput {
    const lots = allLots()
      .filter((l) => !status || status === "全部" || l.status === status)
      .map((l) => ({
        id: l.id,
        status: l.status,
        start: l.start,
        cpDate: l.cpDate,
        currentStep: stepName(l.currentStep),
        yield: l.yield,
      }));
    const flagged = lots.filter((l) => l.yield !== null && l.yield < BASELINE_YIELD - 0.03);
    return {
      forModel: {
        today: TODAY,
        baselineYield: BASELINE_YIELD,
        lots: lots.map((l) => ({ ...l, yield: l.yield === null ? null : +l.yield.toFixed(4) })),
        lowYieldLots: flagged.map((l) => l.id),
        note: "start 是投片日期。各工序在投片后的不同天数过站（例如 5100 存储节点刻蚀在投片后第 24 天），判断批次是否在某设备事件之后过站，要看 get_lot_summary 返回的 route。",
      },
      view: { kind: "lots", lots, baseline: BASELINE_YIELD },
      summary: `${lots.length} 个批次，${flagged.length} 个良率低于基线 3 个百分点以上`,
    };
  },
};

const lotSummary = {
  name: "get_lot_summary",
  description:
    "获取单个已完成 CP 测试批次的良率概况：批次良率、各失效 Bin 的失效率与近期基线（其他批次中位数）的对比、每片晶圆良率，以及每道工序的过站日期、设备和各腔体处理的片号（route）。用于判断是哪类失效拉低了良率、这批在什么时候经过了哪台设备。",
  schema: z.object({ lot_id: z.string().describe("批次号，如 N3B417") }),
  run({ lot_id }: { lot_id: string }): ToolOutput {
    const lot = requireTestedLot(lot_id);
    const base = baselineBinRates([lot.id], testedLots());
    const pareto = binPareto(lot).map((p) => ({ ...p, baseline: base[p.bin] }));
    const waferYields = lot.wafers.map((w) => ({ slot: w.slot, yield: w.yield! }));
    const top = [...pareto].sort((a, b) => b.rate - b.baseline - (a.rate - a.baseline))[0];
    const worst = [...waferYields].sort((a, b) => a.yield - b.yield).slice(0, 6);
    return {
      forModel: {
        lotId: lot.id,
        yield: +lot.yield!.toFixed(4),
        baselineYield: BASELINE_YIELD,
        cpDate: lot.cpDate,
        failBins: pareto.map((p) => ({
          bin: p.bin,
          name: BINS[p.bin].name,
          rate: +p.rate.toFixed(4),
          baselineRate: +p.baseline.toFixed(4),
          ratioToBaseline: +(p.rate / Math.max(p.baseline, 1e-4)).toFixed(1),
        })),
        worstWafers: worst.map((w) => ({ slot: w.slot, yield: +w.yield.toFixed(3) })),
        waferYieldRange: [
          +Math.min(...waferYields.map((w) => w.yield)).toFixed(3),
          +Math.max(...waferYields.map((w) => w.yield)).toFixed(3),
        ],
        route: lotRoute(lot),
      },
      view: { kind: "lotSummary", lotId: lot.id, yield: lot.yield!, baseline: BASELINE_YIELD, pareto, waferYields },
      summary: `良率 ${pct(lot.yield!)}；${BINS[top.bin].short} 失效率 ${pct(top.rate, 2)}，基线 ${pct(top.baseline, 2)}`,
    };
  },
};

const waferMaps = {
  name: "analyze_wafer_maps",
  description:
    "对批次内每片晶圆的 CP Bin 图做空间模式识别（边缘环、边缘局部、中心团簇、划伤、局部团簇、随机），并给出叠加图和径向失效分布。可指定关注的失效 Bin；不指定时自动选择相对基线超出最多的 Bin。",
  schema: z.object({
    lot_id: z.string().describe("批次号"),
    focus_bin: binIdSchema.optional().describe("关注的失效 Bin（3~8）"),
  }),
  run({ lot_id, focus_bin }: { lot_id: string; focus_bin?: number }): ToolOutput {
    const lot = requireTestedLot(lot_id);
    let focus = focus_bin as BinId | undefined;
    let auto = false;
    if (!focus) {
      const base = baselineBinRates([lot.id], testedLots());
      const total = Object.values(lot.binCounts!).reduce((a, b) => a + b, 0);
      focus = [...FAIL_BINS].sort(
        (a, b) => lot.binCounts![b] / total - base[b] - (lot.binCounts![a] / total - base[a]),
      )[0];
      auto = true;
    }
    const results = lot.wafers.map((w) => classifyWafer(w, focus));
    const tally: Record<string, number> = {};
    for (const r of results) tally[r.kind] = (tally[r.kind] ?? 0) + 1;
    const radial = radialProfile(lot.wafers, focus);
    const patterned = results.filter((r) => r.kind !== "随机" && r.kind !== "无明显模式");
    const dominant = Object.entries(tally)
      .filter(([k]) => k !== "随机" && k !== "无明显模式")
      .sort((a, b) => b[1] - a[1])[0];
    return {
      forModel: {
        lotId: lot.id,
        focusBin: focus,
        focusBinName: BINS[focus].name,
        focusBinAutoSelected: auto,
        patternCounts: tally,
        wafers: results.map((r) => ({
          slot: r.slot,
          yield: +r.yield.toFixed(3),
          pattern: r.kind,
          confidence: r.confidence,
          focusBinRate: +r.focusRate.toFixed(3),
        })),
        radialFailRate: radial.map((p) => ({ r: p.r, rate: +p.rate.toFixed(4) })),
        note: "r 为归一化半径（0 中心，1 边缘）。",
      },
      view: {
        kind: "waferMaps",
        lotId: lot.id,
        focusBin: focus,
        wafers: lot.wafers.map((w, k) => ({
          slot: w.slot,
          waferId: w.id,
          yield: w.yield!,
          kind: results[k].kind,
          confidence: results[k].confidence,
          bins: Array.from(w.bins!).join(""),
        })),
        stacked: stackedMap(lot.wafers, focus).map((v) => +v.toFixed(3)),
        radial,
        tally,
      },
      summary: patterned.length
        ? `${BINS[focus].short}：${patterned.length} 片呈空间模式，主模式「${dominant[0]}」${dominant[1]} 片`
        : `${BINS[focus].short}：未见明显空间模式`,
    };
  },
};

const commonalityTool = {
  name: "commonality_analysis",
  description:
    "设备共性分析：把晶圆按「某失效 Bin 的失效率是否超过阈值」分成坏片 / 好片，对工艺路线上每道工序的设备与腔体做 2×2 卡方检验，找出坏片高度集中的设备腔体。默认使用所有已完成 CP 的批次以获得足够样本。",
  schema: z.object({
    bin: binIdSchema.describe("用于定义坏片的失效 Bin"),
    threshold: z.coerce.number().min(0.005).max(0.5).optional().describe("该 Bin 失效率超过此值视为坏片，默认 0.05"),
    lot_ids: z.array(z.string()).optional().describe("参与分析的批次；默认全部已完成 CP 的批次"),
  }),
  run({ bin, threshold = 0.05, lot_ids }: { bin: number; threshold?: number; lot_ids?: string[] }): ToolOutput {
    const ids = lot_ids?.length ? lot_ids.map((s) => s.toUpperCase()) : testedLots().map((l) => l.id);
    for (const id of ids) requireTestedLot(id);
    const b = bin as BinId;
    const res = commonality(ids, (w) => focusRate(w, b) > threshold);
    if (!res.badWafers) throw new ToolError(`在 ${ids.length} 个批次中没有晶圆的 ${BINS[b].name} 失效率超过 ${pct(threshold)}，请降低阈值。`);
    const rows = res.rows.slice(0, 8);
    const top = rows[0];
    const criterion = `${BINS[b].short}失效率 > ${pct(threshold, 0)}`;
    // 只分析一两批时，坏片在好几道工序走的是同一组腔体，统计上并列第一，分不出是谁
    const tied = res.rows.filter((r) => r.wafers === top.wafers && r.badWafers === top.badWafers && r.chi2 === top.chi2);
    const note =
      tied.length > 1
        ? `并列第一的有 ${tied.length} 个设备腔体（${tied.map((r) => `${r.tool} ${r.chamber}`).join("、")}）：参与分析的坏片在这几道工序走的是同一组腔体，统计上分不出是谁，排在第一的只是顺序靠前。${ids.length < testedLots().length ? "去掉 lot_ids（默认用全部已测批次）再做一次，样本够了才能区分。" : "需要结合设备日志和在线量测判断。"}`
        : undefined;
    return {
      forModel: {
        criterion,
        lotsAnalyzed: ids,
        wafers: res.wafers,
        badWafers: res.badWafers,
        ...(note ? { note } : {}),
        ranking: rows.map((r) => ({
          step: `${r.stepId} ${r.stepName}`,
          tool: r.tool,
          chamber: r.chamber,
          wafers: r.wafers,
          badWafers: r.badWafers,
          badRate: +r.badRate.toFixed(3),
          othersBadRate: +r.othersBadRate.toFixed(3),
          chi2: +r.chi2.toFixed(1),
          pValue: Number(r.pValue.toExponential(2)),
        })),
      },
      view: { kind: "commonality", criterion, wafers: res.wafers, bad: res.badWafers, rows },
      summary: note
        ? `${res.badWafers}/${res.wafers} 片为坏片；${tied.length} 个腔体并列最集中（${top.badWafers}/${top.wafers}），样本不够，分不出是谁`
        : `${res.badWafers}/${res.wafers} 片为坏片；最集中：${top.tool} 腔体 ${top.chamber}（${top.badWafers}/${top.wafers}，p = ${sci(top.pValue)}）`,
    };
  },
};

const equipmentLog = {
  name: "query_equipment_log",
  description:
    "查询设备事件日志：PM 保养、复机认证、告警、停机、配方变更，含详细描述。可按腔体和日期范围筛选。用于核实可疑设备腔体在异常开始前后发生了什么。",
  schema: z.object({
    tool_id: z.string().describe("设备号，如 ETCH-07"),
    chamber: z.string().optional().describe("腔体 / 研磨头，如 C 或 H2"),
    start_date: dateSchema.optional(),
    end_date: dateSchema.optional(),
  }),
  run({ tool_id, chamber, start_date, end_date }: { tool_id: string; chamber?: string; start_date?: string; end_date?: string }): ToolOutput {
    const events = queryEvents(tool_id, chamber, start_date, end_date);
    if (!events) throw new ToolError(`设备 ${tool_id} 不存在。`);
    const notable = events.filter((e) => e.severity !== "信息" || e.type !== "告警");
    return {
      forModel: {
        tool: tool_id.toUpperCase(),
        chamber: chamber?.toUpperCase() ?? "全部",
        range: [start_date ?? "不限", end_date ?? "不限"],
        count: events.length,
        events: events.slice(0, 40),
      },
      view: {
        kind: "events",
        tool: tool_id.toUpperCase(),
        chamber: chamber?.toUpperCase() ?? null,
        from: start_date ?? null,
        to: end_date ?? null,
        events,
      },
      summary: `${events.length} 条事件，${notable.filter((e) => e.severity !== "信息").length} 条警告或严重`,
    };
  },
};

const metroTools = (p: MetrologyParam) => STEP_BY_ID[PARAM_META[p].step].tools.map((t) => t.id);
const METRO_PARAMS = (Object.keys(PARAM_META) as MetrologyParam[])
  .map((p) => {
    const m = PARAM_META[p];
    return `${p}（${m.name}，${m.sites.length > 2 ? `${m.sites.length} 个径向位置` : m.sites.join("与")}；工序 ${m.step} ${stepName(m.step)}，设备 ${metroTools(p).join("、")}）`;
  })
  .join("；");

const metrology = {
  name: "query_inline_metrology",
  description:
    `查询在线量测数据，每个参数只在对应工序的设备上有数据：${METRO_PARAMS}。返回按腔体汇总的各位置均值和数据覆盖的日期范围；给出 split_date 时每个腔体再按该日期拆成前后两组。验证设备事件（如 PM）的影响时，split_date 应填事件日期。`,
  schema: z.object({
    parameter: z.enum(["SN_BOTTOM_CD", "CMP_DEFECT", "TIN_THICKNESS"]),
    tool_id: z.string().optional().describe("只看某台设备"),
    start_date: dateSchema.optional(),
    end_date: dateSchema.optional(),
    split_date: dateSchema.optional().describe("对比该日期之前 / 之后（含当天）"),
  }),
  run(input: { parameter: MetrologyParam; tool_id?: string; start_date?: string; end_date?: string; split_date?: string }): ToolOutput {
    const meta = PARAM_META[input.parameter];
    const points = queryMetrology(input.parameter, input.tool_id, input.start_date, input.end_date);
    if (!points.length) {
      const tools = metroTools(input.parameter);
      if (input.tool_id && !tools.includes(input.tool_id.toUpperCase())) {
        throw new ToolError(`${input.parameter} 在工序 ${meta.step} ${stepName(meta.step)} 量测，只有 ${tools.join("、")} 有数据；${input.tool_id} 不做这道工序。`);
      }
      const all = queryMetrology(input.parameter, input.tool_id);
      throw new ToolError(
        all.length ? `所选日期范围内没有量测数据。${input.tool_id?.toUpperCase() ?? "全部设备"} 的 ${input.parameter} 数据覆盖 ${all[0].date} 至 ${all.at(-1)!.date}。` : "所选条件下没有量测数据。",
      );
    }
    const mean = (rows: typeof points) =>
      meta.sites.map((_, i) => +(rows.reduce((s, p) => s + p.values[i], 0) / rows.length).toFixed(2));
    const groups = new Map<string, typeof points>();
    for (const p of points) {
      const keys = [`${p.tool}/${p.chamber}`];
      if (input.split_date) keys[0] += p.date >= input.split_date ? `（${input.split_date} 起）` : `（${input.split_date} 前）`;
      groups.set(keys[0], [...(groups.get(keys[0]) ?? []), p]);
    }
    const summaryRows = [...groups].sort((a, b) => a[0].localeCompare(b[0])).map(([group, rows]) => {
      const m = mean(rows);
      const oos = rows.filter((p) => p.values.some((v) => (meta.lsl !== undefined && v < meta.lsl) || (meta.usl !== undefined && v > meta.usl))).length;
      return {
        group,
        n: rows.length,
        dates: [rows[0].date, rows.at(-1)!.date],
        lots: [...new Set(rows.map((p) => p.lotId))],
        mean: Object.fromEntries(meta.sites.map((s, i) => [s, m[i]])),
        outOfSpecWafers: oos,
      };
    });
    const oosTotal = summaryRows.reduce((s, r) => s + r.outOfSpecWafers, 0);
    return {
      forModel: {
        parameter: input.parameter,
        name: meta.name,
        step: `${meta.step} ${stepName(meta.step)}`,
        unit: meta.unit,
        spec: { lsl: meta.lsl ?? null, usl: meta.usl ?? null },
        sites: meta.sites,
        byGroup: summaryRows,
      },
      view: { kind: "metrology", param: input.parameter, tool: input.tool_id?.toUpperCase() ?? null, splitDate: input.split_date ?? null, points },
      summary: `${points.length} 片量测，${oosTotal} 片有位置超规格`,
    };
  },
};

const DOC_TYPES = ["8D案例", "SOP", "设备手册", "失效机理"] as const;

const knowledge = {
  name: "search_fa_knowledge",
  description:
    "检索工厂知识库：历史 FA/8D 案例、SOP 与 OCAP 规范、设备手册、DRAM 失效机理。关键词和语义混合检索，可以用自然语言描述现象，返回最相关的若干段原文（文档编号、章节、正文）。需要整篇文档时再用 read_kb_document。",
  schema: z.object({
    query: z.string().describe("要找什么，可以是关键词也可以是一句话，如「更换聚焦环后边缘 CD 收缩导致数据保持失效」"),
    pattern: z.string().optional().describe("空间模式，如 边缘环 / 划伤 / 中心团簇；填了会优先返回同模式的 8D 案例"),
    bin: binIdSchema.optional().describe("失效 Bin；填了会优先返回同 Bin 的 8D 案例"),
    doc_type: z.enum(DOC_TYPES).optional().describe("只查某一类文档"),
  }),
  async run({ query, pattern, bin, doc_type }: { query: string; pattern?: string; bin?: number; doc_type?: KbDocType }): Promise<ToolOutput> {
    const { mode, warning, hits, relevance } = await searchKnowledge({ query, pattern, bin, docType: doc_type });
    const searchMode = mode === "hybrid" ? "关键词+语义混合检索" : "仅关键词检索";
    // 检索不到时要承认：前几条都不够相关，就不把它们当命中交给模型，免得模型拿不相干的案例硬凑「历史先例」
    if (!relevance.reliable) {
      const best = `关键词覆盖率 ${relevance.coverage}（门槛 ${relevance.minCoverage}）` + (relevance.similarity !== null ? `，语义相似度 ${relevance.similarity.toFixed(2)}（门槛 ${relevance.minSimilarity}）` : "");
      const nearest = [...new Map(hits.map((h) => [h.docId, { docId: h.docId, title: h.title }])).values()].slice(0, 3);
      return {
        forModel: {
          query,
          searchMode,
          ...(warning ? { warning } : {}),
          result: "知识库里没有可靠的先例",
          relevance: `最相关的几段 ${best}，都没达到门槛`,
          hits: [],
          nearest,
          hint: "这次没有检索到足够相关的内容。如果检索词是口语化的描述，换成文档里会用的专业术语（设备部件、工艺名、失效模式）再查一次；仍然没有，就在报告里如实写「知识库中没有相同机理的历史先例」，D5 / D7 按本次证据自己制定。nearest 只是最接近的文档标题，不代表相关，没读过原文不要引用，也不要凭印象补充案例或规范条款。",
        },
        view: { kind: "knowledge", query, mode, hits: [], relevance, weak: hits.slice(0, 3) },
        summary: `知识库里没有可靠的先例（覆盖率 ${relevance.coverage}${relevance.similarity !== null ? `、相似度 ${relevance.similarity.toFixed(2)}` : ""}，都低于门槛）`,
      };
    }
    return {
      forModel: {
        query,
        searchMode,
        ...(warning ? { warning } : {}),
        hits: hits.map((h) => ({
          cite: `[${h.docId} §${h.section}]`,
          type: h.type,
          title: h.title,
          date: h.date,
          ...(h.pattern ? { pattern: h.pattern, bins: h.bins } : {}),
          text: h.text,
        })),
        hint:
          "引用知识库内容时照抄每段的 cite 注明出处，格式 [文档编号 §章节]。片段不够时用 read_kb_document 读全文。" +
          (relevance.judged ? "" : "这次向量模型不可用，没法判断这些片段是否真的相关：先看原文讲的是不是同一机理，不是就当作没有历史先例，不要拿来凑数。"),
      },
      view: { kind: "knowledge", query, mode, hits, relevance },
      summary: `${hits.length} 段相关原文，最相关 ${hits[0].docId} §${hits[0].section}`,
    };
  },
};

const readDocument = {
  name: "read_kb_document",
  description: "按文档编号读取知识库里的整篇文档，用于核对检索片段的上下文或查看完整的纠正措施与规范条款。编号要来自本次检索结果：命中片段的文档编号，或片段正文里提到的其他文档编号。",
  schema: z.object({
    doc_id: z.string().describe("文档编号，来自 search_fa_knowledge 的结果"),
  }),
  run({ doc_id }: { doc_id: string }): ToolOutput {
    const doc = getDocument(doc_id);
    if (!doc) throw new ToolError(`知识库里没有 ${doc_id}。现有文档：${listDocuments().map((d) => d.id).join("、")}`);
    return {
      forModel: doc,
      view: { kind: "document", doc },
      summary: `${doc.type} ${doc.id}，${doc.sections.length} 个章节`,
    };
  },
};

const exposure = {
  name: "find_exposed_lots",
  description:
    "风险评估：找出在某日期之后经过指定设备腔体的所有批次与晶圆，包括已测批次（给出受影响晶圆良率）和仍在制的批次（给出当前工序），用于制定围堵（containment）范围。",
  schema: z.object({
    tool_id: z.string(),
    chamber: z.string(),
    since: dateSchema.describe("起始日期（含）"),
    until: dateSchema.optional().describe("截止日期（含），问题已修复时填写修复日期"),
  }),
  run({ tool_id, chamber, since, until }: { tool_id: string; chamber: string; since: string; until?: string }): ToolOutput {
    const t = tool_id.toUpperCase();
    const ch = chamber.toUpperCase();
    const found = findTool(t);
    if (!found) throw new ToolError(`设备 ${tool_id} 不存在。`);
    if (!found.tool.chambers.includes(ch)) throw new ToolError(`${t} 没有腔体 ${ch}，可选：${found.tool.chambers.join("、")}`);
    const stepId = found.step.id;
    const lots = allLots()
      .map((lot) => {
        const hit = lot.wafers.filter((w) => {
          const r = w.route[stepId];
          return r && r.tool === t && r.chamber === ch && r.date >= since && (!until || r.date <= until);
        });
        if (!hit.length) return null;
        const ys = hit.filter((w) => w.yield !== null).map((w) => w.yield!);
        return {
          lotId: lot.id,
          status: lot.status,
          currentStep: stepName(lot.currentStep),
          date: hit[0].route[stepId].date,
          slots: hit.map((w) => w.slot),
          affectedYield: ys.length ? ys.reduce((a, b) => a + b, 0) / ys.length : null,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    const wip = lots.filter((l) => l.status === "在制");
    return {
      forModel: {
        tool: t,
        chamber: ch,
        step: `${stepId} ${found.step.name}`,
        since,
        until: until ?? null,
        lots: lots.map((l) => ({ ...l, affectedYield: l.affectedYield === null ? null : +l.affectedYield.toFixed(3) })),
        totals: { lots: lots.length, wafers: lots.reduce((s, l) => s + l.slots.length, 0), wipLots: wip.length, wipWafers: wip.reduce((s, l) => s + l.slots.length, 0) },
      },
      view: { kind: "exposure", tool: t, chamber: ch, since, lots },
      summary: `${lots.length} 个批次 ${lots.reduce((s, l) => s + l.slots.length, 0)} 片受影响，其中在制 ${wip.length} 批`,
    };
  },
};

const report = {
  name: "publish_8d_report",
  description:
    "在调查结束时发布 8D 报告草稿（D2 问题描述、D3 围堵、D4 根因与证据、D5 纠正措施、D7 预防措施）。只在证据链完整后调用一次。",
  schema: z.object({
    title: z.string(),
    severity: z.enum(["高", "中", "低"]),
    lot_ids: z.array(z.string()).describe("涉及批次"),
    d2_problem: z.string(),
    d3_containment: z.array(z.string()),
    d4_root_cause: z.string(),
    evidence: z.array(z.string()).describe("支撑根因的证据，每条注明来源数据"),
    d5_corrective: z.array(z.string()),
    d7_preventive: z.array(z.string()),
    confidence: z.coerce.number().min(0).max(1).describe("对根因结论的置信度 0~1"),
  }),
  run(i: {
    title: string;
    severity: "高" | "中" | "低";
    lot_ids: string[];
    d2_problem: string;
    d3_containment: string[];
    d4_root_cause: string;
    evidence: string[];
    d5_corrective: string[];
    d7_preventive: string[];
    confidence: number;
  }, ctx?: ToolContext): ToolOutput {
    // 发布前自检：拿报告和本次工具实际返回过的东西对账，批次有问题就退回给模型改（见 review.ts）。
    // 引用、数字对不上只提示不退回：照常发布，标在报告上给人核对。没有上下文（比如单独测试这个工具）时跳过自检。
    const ledger = ctx?.ledger();
    const issues = ledger ? reviewReport(i, ledger) : [];
    const blocking = issues.filter(blocksPublish);
    const rejections = ledger ? rejectionsSoFar(ledger) : 0;
    // 上次退回过、这次原样又出现的问题不再退回：照着改了还在，多半是自检判错了，标在报告上给人看
    const before = new Set(ledger ? lastRejectedIssues(ledger) : []);
    const fresh = blocking.filter((x) => !before.has(x.text));
    if (fresh.length && rejections < MAX_REVIEW_ROUNDS) {
      const attempt = rejections + 1;
      return {
        forModel: {
          published: false,
          issues: fresh.map((x) => x.text),
          instruction:
            "发布前自动检查发现以上问题，报告没有发布。请逐条改正：先确认 find_exposed_lots 的查询条件，按它返回的批次、片号、过站日期改。全部改完后重新调用 publish_8d_report。",
        },
        view: { kind: "review", issues: fresh, attempt, max: MAX_REVIEW_ROUNDS },
        summary: `发布前自检发现 ${fresh.length} 处问题，已退回修改（第 ${attempt}/${MAX_REVIEW_ROUNDS} 次）`,
      };
    }
    const r: Report8D = {
      id: `8D-${TODAY.replaceAll("-", "")}-${String(Math.abs(i.title.length * 37) % 90 + 10)}`,
      title: i.title,
      severity: i.severity,
      lotIds: i.lot_ids,
      createdAt: TODAY,
      d2Problem: i.d2_problem,
      d3Containment: i.d3_containment,
      d4RootCause: i.d4_root_cause,
      evidence: i.evidence,
      d5Corrective: i.d5_corrective,
      d7Preventive: i.d7_preventive,
      confidence: i.confidence,
      review: ledger ? { rounds: rejections, issues } : undefined,
    };
    // 退回次数用完还有问题、同样的问题改了还在、或者只有引用和数字提示：照常发布，附在报告上给人看
    const notes = issues.length - blocking.length;
    const note = [
      blocking.length ? `，仍有 ${blocking.length} 处自检问题未改完` : rejections ? `，自检退回 ${rejections} 次后通过` : "",
      notes ? `，${notes} 处待人工核对` : "",
    ].join("");
    return {
      forModel: {
        published: true,
        reportId: r.id,
        ...(ledger
          ? {
              selfCheck: {
                ...(blocking.length ? { passed: false, unresolved: blocking.map((x) => x.text) } : { passed: true, rounds: rejections }),
                ...(notes ? { toVerify: issues.filter((x) => !blocksPublish(x)).map((x) => x.text) } : {}),
              },
            }
          : {}),
      },
      view: { kind: "report", report: r },
      summary: `已生成 ${r.id}${note}`,
    };
  },
};

const loadSkill = {
  name: "load_skill",
  description:
    "加载一份技能手册：某类任务的完整做法（步骤、判断规则、写法要求）。系统提示词里只列了每个技能什么时候用，开始这类任务前先加载，再按手册做。同一次对话里加载过的不用再加载，内容就在前面。",
  schema: z.object({
    name: z.enum(listSkills().map((s) => s.name) as [string, ...string[]]).describe("技能名，见系统提示词里的技能目录"),
  }),
  run({ name }: { name: string }, ctx?: ToolContext): ToolOutput {
    const skill = getSkill(name)!;
    // 这次对话前面已经把全文交给过模型，就不再发一遍，省 token
    const loaded = ctx?.ledger().calls.some((c) => c.name === "load_skill" && c.ok && (c.output as { instructions?: string } | undefined)?.instructions && (c.input as { name?: string }).name === name);
    if (loaded)
      return {
        forModel: { skill: name, title: skill.title, alreadyLoaded: true, hint: "这份技能在本次对话前面已经加载过，内容就在上文，直接照着做。" },
        view: { kind: "skill", name, title: skill.title, description: skill.description, body: null },
        summary: `「${skill.title}」前面已经加载过`,
      };
    return {
      forModel: { skill: name, title: skill.title, instructions: skill.body, hint: "按这份手册的步骤推进。它会一直留在对话里，后面不用重复加载。" },
      view: { kind: "skill", name, title: skill.title, description: skill.description, body: skill.body },
      summary: `已加载「${skill.title}」（${skill.body.length} 字）`,
    };
  },
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const TOOLS: { name: string; description: string; schema: z.ZodObject<any>; run: (input: any, ctx?: ToolContext) => ToolOutput | Promise<ToolOutput> }[] = [
  listLots,
  lotSummary,
  waferMaps,
  commonalityTool,
  equipmentLog,
  metrology,
  knowledge,
  readDocument,
  exposure,
  report,
  loadSkill,
];

export { TOOL_LABELS } from "./labels";

// 给 Claude 的工具定义（JSON Schema 由 zod 生成）
export function toolDefinitions() {
  return TOOLS.map((t) => {
    const schema = z.toJSONSchema(t.schema, { io: "input" }) as Record<string, unknown>;
    delete schema.$schema;
    return {
      name: t.name,
      description: t.description,
      input_schema: schema as { type: "object"; [k: string]: unknown },
      eager_input_streaming: true,
    };
  });
}

export type ToolRun =
  | { ok: true; output: ToolOutput }
  | { ok: false; code: "INVALID_INPUT" | "UNKNOWN_TOOL" | "TOOL_ERROR"; message: string };

/** ctx 可选：传了账本，publish_8d_report 才会做发布前自检 */
export async function runTool(name: string, input: unknown, ctx?: ToolContext): Promise<ToolRun> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { ok: false, code: "UNKNOWN_TOOL", message: `未知工具 ${name}` };
  const parsed = tool.schema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: `参数校验失败：${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"} ${i.message}`).join("；")}`,
    };
  }
  try {
    return { ok: true, output: await tool.run(parsed.data, ctx) };
  } catch (err) {
    if (err instanceof ToolError) return { ok: false, code: "TOOL_ERROR", message: err.message };
    throw err;
  }
}
