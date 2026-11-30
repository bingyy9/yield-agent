// 检索评测：一组「问题 → 应该找到的文档」，分别用 纯关键词 / 纯向量 / 混合 三种方式检索，算命中率。
// 用法：npm run kb:eval
// 指标：Hit@3 = 正确文档出现在前 3 条里的比例；MRR = 正确文档名次倒数的平均（第 1 名得 1，第 2 名得 0.5…）
import { searchKnowledge } from "../src/lib/rag/search";

const CASES: { query: string; expect: string; note: string }[] = [
  // 用词和文档基本一致：关键词检索的主场
  { query: "刻蚀 聚焦环 边缘 CD 数据保持", expect: "FA-2025-031", note: "术语一致" },
  { query: "CMP 划伤 抛光垫 保持环", expect: "FA-2024-118", note: "术语一致" },
  { query: "TiN 喷淋头 中心 漏电", expect: "FA-2025-007", note: "术语一致" },
  { query: "季化 片数 不足 豁免 审批", expect: "SOP-ETCH-012", note: "术语一致" },
  // 编号、型号、参数名：向量模型不认识，必须靠关键词
  { query: "SOP-CMP-005", expect: "SOP-CMP-005", note: "文档编号" },
  { query: "ETCH-05 B 腔 He 背压", expect: "FA-2025-019", note: "设备编号" },
  { query: "TiCl4 流量偏差 处置", expect: "SOP-DEP-008", note: "化学式" },
  { query: "GIDL", expect: "MECH-DRAM-RET", note: "英文缩写" },
  // 换了说法、口语化：关键词对不上，靠向量理解意思
  { query: "晶圆最外面一圈存不住数据，前几天刚换过腔体里的环", expect: "FA-2025-031", note: "口语换说法" },
  { query: "研磨垫用太久了把片子刮花", expect: "FA-2024-118", note: "口语换说法" },
  { query: "设备保养完之后要满足什么条件才能重新上线生产", expect: "SOP-ETCH-012", note: "口语换说法" },
  { query: "电容里的电荷为什么会漏掉", expect: "MECH-DRAM-RET", note: "口语换说法" },
  { query: "清洗后片子没甩干留下印子", expect: "FA-2024-140", note: "口语换说法" },
  { query: "良率掉到多少要启动应急处理", expect: "OCAP-YE-001", note: "口语换说法" },
  { query: "坏片都在同一批里，共性分析的结果还可信吗", expect: "SOP-YE-003", note: "口语换说法" },
  { query: "退火炉的灯老了外圈温度不够", expect: "FA-2024-010", note: "口语换说法" },
];

type Mode = "keyword" | "vector" | "hybrid";

async function main() {
  const modes: Mode[] = ["keyword", "vector", "hybrid"];
  const stats = Object.fromEntries(modes.map((m) => [m, { hit3: 0, mrr: 0 }])) as Record<Mode, { hit3: number; mrr: number }>;
  const rows: string[] = [];
  for (const c of CASES) {
    const cells: string[] = [];
    for (const m of modes) {
      const r = await searchKnowledge({ query: c.query, topK: 10, perDoc: 1, only: m === "hybrid" ? undefined : m });
      const rank = r.hits.findIndex((h) => h.docId === c.expect) + 1;
      if (rank && rank <= 3) stats[m].hit3++;
      if (rank) stats[m].mrr += 1 / rank;
      cells.push(rank ? `#${rank}` : "—");
    }
    rows.push(`${cells.map((x) => x.padEnd(4)).join(" ")}  ${c.note.padEnd(6, "　")} ${c.query} → ${c.expect}`);
  }
  console.log("关键词 向量 混合  类型    问题 → 期望文档");
  console.log(rows.join("\n"));
  console.log("");
  for (const m of modes) {
    const s = stats[m];
    const name = { keyword: "纯关键词（BM25）", vector: "纯向量", hybrid: "混合（RRF）" }[m];
    console.log(`${name.padEnd(12, "　")} Hit@3 ${s.hit3}/${CASES.length}  MRR ${(s.mrr / CASES.length).toFixed(2)}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
