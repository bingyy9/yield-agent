// 混合检索：BM25 关键词检索 + 向量语义检索，用 RRF 把两份排名融合成一份。
// 索引 data/kb-index.json 由 scripts/build-kb.ts 离线生成；这里只读，不需要任何数据库。
import { readFileSync } from "node:fs";
import path from "node:path";
import { chunkText } from "./corpus";
import { EMBED_MODEL, embedQuery } from "./embed";
import { tokenize } from "./tokenize";
import type { KbDocType, KbDocument, KbHit, KbIndex, Relevance } from "./types";

const BM25_K1 = 1.2; // 词频饱和速度：同一个词出现第 2、3 次时加分越来越少
const BM25_B = 0.75; // 长度惩罚：长段落天然词多，要压一压
const RRF_K = 60; // RRF 常数，论文和各家实现的通用取值
const CANDIDATES = 50; // 每路只取前 50 名参与融合
// 元数据加分：8D 案例的空间模式 / Bin 和查询条件一致时，各加「半个第一名」
const META_BOOST = 0.5 / (RRF_K + 1);
const EMBED_TIMEOUT_MS = 30_000;
// 「有没有可靠命中」的门槛，两条满足一条就算知识库里有相关内容（标定见 npm run kb:eval 的拒答部分）：
// ① 关键词覆盖：查询里的词（按 IDF 加权，越稀有的词越重）有多少出现在这一段里。专业术语、编号对得上时很准
// ② 语义相似度：口语、换说法的查询关键词对不上，靠向量兜底。领域内的无关查询相似度也有 0.55~0.6，所以门槛不能太低
// 只看前 RELEVANCE_TOP 条：模型实际看到的就是这几条。
// 向量模型不可用时不做判断、不拦：只看覆盖率分不开两类（kb:eval 里 Agent 原话低到 0.36，没答案的「探针卡」有 0.37），
// 硬拦会把正常检索也拒掉（降级时 test:review 就是这么挂的），所以照常返回，让模型自己核对机理
export const MIN_COVERAGE = 0.45;
export const MIN_SIMILARITY = 0.62;
const RELEVANCE_TOP = 5;

interface Bm25Index {
  tf: Map<string, number>[]; // 每块里每个词出现几次
  len: number[]; // 每块的词数
  avgLen: number;
  df: Map<string, number>; // 每个词出现在几块里
}

let cache: { index: KbIndex; bm25: Bm25Index } | null = null;

function load() {
  if (cache) return cache;
  const index = JSON.parse(readFileSync(path.join(process.cwd(), "data", "kb-index.json"), "utf8")) as KbIndex;
  if (index.model !== EMBED_MODEL) {
    throw new Error(`知识库索引用的是 ${index.model}，查询用的是 ${EMBED_MODEL}，两者必须一致。请运行 npm run kb:build`);
  }
  const titles = new Map(index.docs.map((d) => [d.id, d.title]));
  const tf: Map<string, number>[] = [];
  const len: number[] = [];
  const df = new Map<string, number>();
  for (const c of index.chunks) {
    const tokens = tokenize(chunkText(c.docId, titles.get(c.docId)!, c));
    const m = new Map<string, number>();
    for (const t of tokens) m.set(t, (m.get(t) ?? 0) + 1);
    for (const t of m.keys()) df.set(t, (df.get(t) ?? 0) + 1);
    tf.push(m);
    len.push(tokens.length);
  }
  const avgLen = len.reduce((a, b) => a + b, 0) / len.length;
  cache = { index, bm25: { tf, len, avgLen, df } };
  return cache;
}

const idf = (n: number, df: number) => Math.log(1 + (n - df + 0.5) / (df + 0.5));

// BM25：查询里每个词，按「这块里出现得多不多 × 这个词稀不稀有」打分再相加
function bm25Scores(query: string, { tf, len, avgLen, df }: Bm25Index) {
  const n = tf.length;
  const terms = [...new Set(tokenize(query))];
  return tf.map((m, i) => {
    let s = 0;
    for (const t of terms) {
      const f = m.get(t);
      if (!f) continue;
      s += idf(n, df.get(t)!) * ((f * (BM25_K1 + 1)) / (f + BM25_K1 * (1 - BM25_B + (BM25_B * len[i]) / avgLen)));
    }
    return s;
  });
}

// 关键词覆盖率：查询词的 IDF 总量里，这一段命中了多少。知识库里一次都没出现过的词 IDF 最大，
// 所以「EUV 掩模 缺陷」这种只有「缺陷」对得上的查询，覆盖率很低
function coverage(terms: string[], m: Map<string, number>, { tf, df }: Bm25Index) {
  const w = terms.map((t) => idf(tf.length, df.get(t) ?? 0));
  const total = w.reduce((a, b) => a + b, 0);
  return total ? terms.reduce((a, t, k) => a + (m.has(t) ? w[k] : 0), 0) / total : 0;
}

// 向量检索：查询向量和每一块的向量做点积（都已归一化，点积 = 余弦相似度）。120 块、512 维，暴力算一遍不到 1 毫秒
async function vectorScores(query: string, index: KbIndex) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("向量模型加载超时")), EMBED_TIMEOUT_MS);
  });
  const q = await Promise.race([embedQuery(query), timeout]).finally(() => clearTimeout(timer));
  return index.chunks.map((c) => c.vec.reduce((s, x, i) => s + x * q[i], 0));
}

// 把分数变成名次：只给分数 > 阈值的前 CANDIDATES 个排名，第一名是 1
function ranks(scores: number[], min: number) {
  const order = scores
    .map((s, i) => [s, i] as const)
    .filter(([s]) => s > min)
    .sort((a, b) => b[0] - a[0])
    .slice(0, CANDIDATES);
  const r = new Map<number, number>();
  order.forEach(([, i], k) => r.set(i, k + 1));
  return r;
}

export interface SearchOptions {
  query: string;
  pattern?: string;
  bin?: number;
  docType?: KbDocType;
  topK?: number;
  perDoc?: number; // 同一篇文档最多返回几块，避免一篇长文档把结果占满
  only?: "keyword" | "vector"; // 只用一路检索，评测对比时用（scripts/eval-kb.ts）
}

export async function searchKnowledge({ query, pattern, bin, docType, topK = 5, perDoc = 2, only }: SearchOptions) {
  const { index, bm25 } = load();
  const meta = new Map(index.docs.map((d) => [d.id, d]));

  const terms = [...new Set(tokenize(query))];
  const bmRank = only === "vector" ? new Map<number, number>() : ranks(bm25Scores(query, bm25), 0);
  let sims: number[] | null = null;
  let warning: string | null = null;
  try {
    if (only !== "keyword") sims = await vectorScores(query, index);
  } catch (err) {
    // 模型下载失败或加载超时：退回纯关键词检索，调查不中断
    warning = `向量模型不可用（${(err as Error).message}），本次只用了关键词检索`;
    console.warn(`[kb] ${warning}`);
  }
  const vecRank = sims ? ranks(sims, -1) : new Map<number, number>();

  // RRF：每一路里排第 r 名，就得 1/(60 + r) 分；两路都靠前的块分数最高
  const fused = index.chunks.map((c, i) => {
    const d = meta.get(c.docId)!;
    let score = 0;
    const br = bmRank.get(i);
    const vr = vecRank.get(i);
    if (br) score += 1 / (RRF_K + br);
    if (vr) score += 1 / (RRF_K + vr);
    if (score > 0 && d.type === "8D案例") {
      if (pattern && d.pattern === pattern) score += META_BOOST;
      if (bin && d.bins?.includes(bin)) score += META_BOOST;
    }
    return { i, score, br: br ?? null, vr: vr ?? null };
  });

  const perDocCount = new Map<string, number>();
  const hits: KbHit[] = [];
  for (const f of fused.filter((f) => f.score > 0).sort((a, b) => b.score - a.score)) {
    const c = index.chunks[f.i];
    const d = meta.get(c.docId)!;
    if (docType && d.type !== docType) continue;
    const used = perDocCount.get(d.id) ?? 0;
    if (used >= perDoc) continue;
    perDocCount.set(d.id, used + 1);
    hits.push({
      chunkId: c.id,
      docId: d.id,
      type: d.type,
      title: d.title,
      date: d.date,
      section: c.section,
      text: c.text,
      ...(d.pattern ? { pattern: d.pattern } : {}),
      ...(d.bins ? { bins: d.bins } : {}),
      bm25Rank: f.br,
      vectorRank: f.vr,
      similarity: sims ? +sims[f.i].toFixed(3) : null,
      coverage: +coverage(terms, bm25.tf[f.i], bm25).toFixed(2),
      score: +f.score.toFixed(4),
    });
    if (hits.length >= topK) break;
  }
  // 判断这次检索到底有没有找到东西：RRF 只管排序，再不相关也会凑满 topK 条，所以要单独看绝对分数
  const top = hits.slice(0, RELEVANCE_TOP);
  const best = {
    coverage: +Math.max(0, ...top.map((h) => h.coverage)).toFixed(2),
    similarity: sims && top.length ? Math.max(...top.map((h) => h.similarity!)) : null,
  };
  const relevance: Relevance = {
    ...best,
    judged: !!sims,
    reliable: !sims || best.coverage >= MIN_COVERAGE || best.similarity! >= MIN_SIMILARITY,
    minCoverage: MIN_COVERAGE,
    minSimilarity: sims ? MIN_SIMILARITY : null,
  };
  return { mode: !sims ? ("keyword" as const) : only === "vector" ? ("vector" as const) : ("hybrid" as const), warning, hits, relevance };
}

// 按 id 取整篇文档（把同一章节的块拼回去）
export function getDocument(id: string): KbDocument | null {
  const { index } = load();
  const d = index.docs.find((x) => x.id.toUpperCase() === id.trim().toUpperCase());
  if (!d) return null;
  const sections: KbDocument["sections"] = [];
  for (const c of index.chunks.filter((x) => x.docId === d.id)) {
    const last = sections.at(-1);
    if (last?.heading === c.section) last.text += `\n${c.text}`;
    else sections.push({ heading: c.section, text: c.text });
  }
  return { ...d, sections };
}

export function listDocuments() {
  return load().index.docs;
}
