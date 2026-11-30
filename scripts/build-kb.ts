// 构建知识库索引：读 data/kb/*.md → 按章节切块 → 本地模型算向量 → 写 data/kb-index.json
// 用法：npm run kb:build          改了 data/kb 里的文档后执行，生成的索引要一起提交
//       npm run kb:check          只检查索引是否和文档一致，并加载一次模型（部署时用来预下载模型）
import { readFileSync, writeFileSync } from "node:fs";
import { INDEX_PATH, chunkDocument, chunkText, hashSources, loadCorpus } from "../src/lib/rag/corpus";
import { EMBED_MODEL, embedDocuments } from "../src/lib/rag/embed";
import { searchKnowledge } from "../src/lib/rag/search";
import type { KbIndex } from "../src/lib/rag/types";

const BATCH = 16;

async function build() {
  const { docs, raws } = loadCorpus();
  const chunks = docs.flatMap((d) => chunkDocument(d).map((c) => ({ ...c, title: d.title })));
  console.log(`${docs.length} 篇文档，切成 ${chunks.length} 块，开始用 ${EMBED_MODEL} 计算向量…`);

  const t0 = Date.now();
  const vecs: number[][] = [];
  for (let i = 0; i < chunks.length; i += BATCH) {
    vecs.push(...(await embedDocuments(chunks.slice(i, i + BATCH).map((c) => chunkText(c.docId, c.title, c)))));
    process.stdout.write(`\r  ${Math.min(i + BATCH, chunks.length)}/${chunks.length}`);
  }
  console.log(`\n  用时 ${((Date.now() - t0) / 1000).toFixed(1)} 秒`);

  const index: KbIndex = {
    model: EMBED_MODEL,
    dims: vecs[0].length,
    sourceHash: hashSources(raws, EMBED_MODEL),
    builtAt: new Date().toISOString(),
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    docs: docs.map(({ sections: _sections, ...meta }) => meta),
    // 保留 4 位小数：对相似度几乎没有影响，文件小一半
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    chunks: chunks.map(({ title: _title, ...c }, i) => ({ ...c, vec: vecs[i].map((x) => +x.toFixed(4)) })),
  };
  writeFileSync(INDEX_PATH, JSON.stringify(index) + "\n");
  console.log(`已写入 ${INDEX_PATH}（${index.dims} 维，${(JSON.stringify(index).length / 1024).toFixed(0)} KB）`);
}

async function check() {
  const { raws } = loadCorpus();
  const index = JSON.parse(readFileSync(INDEX_PATH, "utf8")) as KbIndex;
  if (index.sourceHash !== hashSources(raws, EMBED_MODEL)) {
    console.error("❌ data/kb 里的文档改过了，但索引没有重建。请运行 npm run kb:build 并提交 data/kb-index.json");
    process.exit(1);
  }
  const t0 = Date.now();
  const r = await searchKnowledge({ query: "聚焦环更换后边缘 CD 收缩" });
  if (r.mode !== "hybrid") {
    console.error(`❌ ${r.warning}`);
    process.exit(1);
  }
  console.log(`✅ 索引与文档一致，向量模型可用（${Date.now() - t0} ms），首条命中 ${r.hits[0]?.chunkId}`);
}

(process.argv.includes("--check") ? check() : build()).catch((err) => {
  console.error(err);
  process.exit(1);
});
