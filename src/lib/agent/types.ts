import type { CommonalityRow, PatternKind } from "../fab/analysis";
import type { BinId } from "../fab/core";
import type { EquipEvent } from "../fab/equipment";
import type { KbDocument, KbHit, Relevance } from "../rag/types";
import type { MetrologyParam, MetrologyPoint } from "../fab/metrology";

export interface LotRow {
  id: string;
  status: string;
  start: string;
  cpDate: string | null;
  currentStep: string;
  yield: number | null;
}

export interface Report8D {
  id: string;
  title: string;
  severity: "高" | "中" | "低";
  lotIds: string[];
  createdAt: string;
  d2Problem: string;
  d3Containment: string[];
  d4RootCause: string;
  evidence: string[];
  d5Corrective: string[];
  d7Preventive: string[];
  confidence: number;
  /** 发布前自检：退回修改了几次，最后还剩哪些没改的问题（放行时没改完的照样记下来给人看） */
  review?: { rounds: number; issues: ReviewIssue[] };
}

/** 发布前自检发现的一条问题：批次对不上 / 引用不存在或没读过的章节 / 数字找不到来源 */
export interface ReviewIssue {
  kind: "lots" | "cite" | "number";
  text: string;
}

/**
 * 这类问题要不要退回给模型改。只有批次（影响范围）退回：它是 8D 里最要紧的部分，也是自检真正抓到过错的地方。
 * 引用和数字只提示不退回，标在报告上给人看：16 份日志里引用检查退回了 5 次，全是自检自己解析错了，一次也没抓到模型编章节。
 */
export const blocksPublish = (x: ReviewIssue) => x.kind === "lots";

export type ToolView =
  | { kind: "lots"; lots: LotRow[]; baseline: number }
  | {
      kind: "lotSummary";
      lotId: string;
      yield: number;
      baseline: number;
      pareto: { bin: BinId; count: number; rate: number; baseline: number }[];
      waferYields: { slot: number; yield: number }[];
    }
  | {
      kind: "waferMaps";
      lotId: string;
      focusBin: BinId | null;
      wafers: { slot: number; waferId: string; yield: number; kind: PatternKind; confidence: number; bins: string }[];
      stacked: number[];
      radial: { r: number; rate: number }[];
      tally: Record<string, number>;
    }
  | { kind: "commonality"; criterion: string; wafers: number; bad: number; rows: CommonalityRow[] }
  | { kind: "events"; tool: string; chamber: string | null; from: string | null; to: string | null; events: EquipEvent[] }
  | {
      kind: "metrology";
      param: MetrologyParam;
      tool: string | null;
      splitDate: string | null;
      points: MetrologyPoint[];
    }
  | {
      kind: "knowledge";
      query: string;
      mode: "hybrid" | "keyword" | "vector";
      /** 给模型看的命中；没有可靠命中时为空 */
      hits: KbHit[];
      /** 有没有可靠命中（旧日志里没有这一项，当作有） */
      relevance?: Relevance;
      /** 没有可靠命中时，排在前面但不够相关的几段，界面上折叠显示 */
      weak?: KbHit[];
    }
  | { kind: "document"; doc: KbDocument }
  | {
      kind: "exposure";
      tool: string;
      chamber: string;
      since: string;
      lots: { lotId: string; status: string; currentStep: string; date: string; slots: number[]; affectedYield: number | null }[];
    }
  | { kind: "review"; issues: ReviewIssue[]; attempt: number; max: number }
  /** 加载的技能手册；body 为 null 表示这次对话前面已经加载过，没有再发全文 */
  | { kind: "skill"; name: string; title: string; description: string; body: string | null }
  | { kind: "report"; report: Report8D };

export type AgentEvent =
  | { type: "mode"; mode: "live" | "replay"; model: string }
  | { type: "thinking"; delta: string }
  | { type: "text"; delta: string }
  | { type: "tool_start"; id: string; name: string }
  /** 工具参数的流式片段（JSON 原文的一小段）。前端把它拼起来，就能把写到一半的报告先渲染出来 */
  | { type: "tool_input"; id: string; delta: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; name: string; ok: boolean; summary: string; view?: ToolView; ms: number }
  | { type: "fallback"; from: string; to: string }
  | { type: "history"; messages: unknown[] }
  /** 本次调查的 token 用量和估算花费（pricing.ts 计算）。离线回放 calls 为 0、cny 为 0；没有单价时 cny 为 null */
  | {
      type: "usage";
      model: string;
      calls: number;
      input: number;
      cacheHit: number;
      cacheWrite: number;
      output: number;
      total: number;
      cny: number | null;
      incomplete: boolean;
    }
  | { type: "error"; message: string }
  | { type: "done" };
