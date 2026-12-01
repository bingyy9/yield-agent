// 知识库的数据结构。只有类型，前端也可以放心 import。

export type KbDocType = "8D案例" | "SOP" | "设备手册" | "失效机理";

export interface KbDocMeta {
  id: string;
  type: KbDocType;
  title: string;
  date: string;
  module: string;
  tags: string[];
  // 下面三项只有 8D 案例有
  pattern?: string;
  bins?: number[];
  yieldImpact?: string;
}

export interface KbDocument extends KbDocMeta {
  sections: { heading: string; text: string }[];
}

// 一个检索单元（chunk）：文档里的一个章节
export interface KbChunk {
  id: string; // 例：FA-2025-031#3
  docId: string;
  section: string;
  text: string;
}

// 离线构建好、提交进仓库的索引文件 data/kb-index.json
export interface KbIndex {
  model: string; // 生成向量用的模型，查询时必须用同一个
  dims: number;
  sourceHash: string; // 源文档的指纹，用来发现「改了文档忘了重建索引」
  builtAt: string;
  docs: KbDocMeta[];
  chunks: (KbChunk & { vec: number[] })[];
}

export interface KbHit {
  chunkId: string;
  docId: string;
  type: KbDocType;
  title: string;
  date: string;
  section: string;
  text: string;
  pattern?: string;
  bins?: number[];
  bm25Rank: number | null; // 关键词检索里排第几（没命中为 null）
  vectorRank: number | null; // 向量检索里排第几
  similarity: number | null; // 与查询的余弦相似度
  coverage: number; // 关键词覆盖率：查询词（按 IDF 加权）有多少出现在这一段里，0~1
  score: number; // RRF 融合后的分数
}

// 这次检索有没有可靠命中：前几条里最好的覆盖率 / 相似度，和门槛比
export interface Relevance {
  /** 有没有做相关性判断：向量模型不可用时不判断（只看覆盖率不准），reliable 一律为 true */
  judged: boolean;
  reliable: boolean;
  coverage: number;
  similarity: number | null; // 向量模型不可用时为 null
  minCoverage: number;
  minSimilarity: number | null;
}
