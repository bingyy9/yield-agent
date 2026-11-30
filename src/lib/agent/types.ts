import type { CommonalityRow, PatternKind } from "../fab/analysis";
import type { BinId } from "../fab/core";
import type { EquipEvent } from "../fab/equipment";
import type { KbDocument, KbHit } from "../rag/types";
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
  | { kind: "knowledge"; query: string; mode: "hybrid" | "keyword" | "vector"; hits: KbHit[] }
  | { kind: "document"; doc: KbDocument }
  | {
      kind: "exposure";
      tool: string;
      chamber: string;
      since: string;
      lots: { lotId: string; status: string; currentStep: string; date: string; slots: number[]; affectedYield: number | null }[];
    }
  | { kind: "review"; issues: ReviewIssue[]; attempt: number; max: number }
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
