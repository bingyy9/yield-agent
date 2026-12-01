// 检索评测，两部分。用法：npm run kb:eval
// 一、找得准不准：一组「问题 → 应该找到的文档」，分别用 纯关键词 / 纯向量 / 混合 三种方式检索，算命中率。
//    指标：Hit@3 = 正确文档出现在前 3 条里的比例；MRR = 正确文档名次倒数的平均（第 1 名得 1，第 2 名得 0.5…）
// 二、找不到时认不认：知识库里有答案的问题要判成「有可靠命中」，没有答案的问题要判成「没有可靠先例」，
//    用来标定 search.ts 里的 MIN_COVERAGE / MIN_SIMILARITY 两个门槛。
import { MIN_COVERAGE, MIN_SIMILARITY, searchKnowledge } from "../src/lib/rag/search";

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

// Agent 实际会写的检索词（离线回放里的原话）：门槛必须让它们都判成有可靠命中
const AGENT_QUERIES = [
  "更换聚焦环后季化不足、未做边缘 CD 抽检即放行，边缘 CD 收缩导致数据保持失效",
  "聚焦环更换后复机认证季化片数不足能否豁免",
  "抛光垫寿命末期叠加保持环压力波动，晶圆出现弧形划伤",
  "抛光垫寿命上限多少必须更换，保持环压力超限怎么处置",
  "TiCl4 流量偏差告警后喷淋头中心堵塞，TiN 中心偏薄导致漏电",
  "TiCl4 MFC 流量偏差超阈值是否停机",
];

// 知识库里没有答案的问题。大多是半导体领域内、但这 20 篇文档没写过的主题——最难判，
// 因为「失效」「测试」「缺陷」这些词哪篇都有，语义上也都沾边；最后两条是完全无关的，用来对照
const NO_ANSWER: { query: string; note: string }[] = [
  { query: "引线键合 断线 封装", note: "封装" },
  { query: "塑封料 翘曲 回流焊 分层", note: "封装" },
  { query: "HBM TSV 硅通孔 堆叠 空洞", note: "先进封装" },
  { query: "EUV 掩模 缺陷 修复", note: "光刻掩模" },
  { query: "光刻机 镜头 像差 校准", note: "光刻设备" },
  { query: "离子注入 剂量 偏差 阈值电压漂移", note: "注入" },
  { query: "铜电镀 空洞 互连 电迁移", note: "后段互连" },
  { query: "外延层 堆垛层错 位错", note: "外延" },
  { query: "晶圆 背面 研磨 减薄 碎片", note: "减薄" },
  { query: "栅氧 击穿 TDDB 寿命", note: "可靠性" },
  { query: "高温 老化 测试 HTOL 早期失效", note: "可靠性" },
  { query: "ESD 静电放电 损伤 输入管脚", note: "ESD" },
  { query: "Row Hammer 相邻行 干扰 翻转", note: "DRAM 机理" },
  { query: "NAND 闪存 编程干扰", note: "别的存储器" },
  { query: "探针卡 针痕 接触不良 CP 测试", note: "测试硬件" },
  { query: "洁净室 湿度 超标 报警", note: "厂务" },
  { query: "员工 年假 请假 流程", note: "无关" },
  { query: "食堂 菜单 午饭", note: "无关" },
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
  await rejection();
}

// 二、拒答：和 search_fa_knowledge 工具用一样的参数检索，看判成「有可靠命中」还是「没有可靠先例」
async function rejection() {
  type Row = { query: string; note: string; answerable: boolean; coverage: number; similarity: number; reliable: boolean };
  const rows: Row[] = [];
  const answerable = [...CASES.map((c) => ({ query: c.query, note: c.note })), ...AGENT_QUERIES.map((query) => ({ query, note: "Agent 原话" }))];
  for (const [list, ok] of [
    [answerable, true],
    [NO_ANSWER, false],
  ] as const)
    for (const c of list) {
      const { relevance: r } = await searchKnowledge({ query: c.query });
      rows.push({ ...c, answerable: ok, coverage: r.coverage, similarity: r.similarity ?? 0, reliable: r.reliable });
    }
  const judge = (r: Row, cov: number, sim: number) => r.coverage >= cov || r.similarity >= sim;

  console.log(`\n拒答：覆盖率 ≥ ${MIN_COVERAGE} 或 相似度 ≥ ${MIN_SIMILARITY} 才算有可靠命中`);
  console.log("覆盖率 相似度 判定        类型        问题");
  for (const r of rows) {
    const verdict = r.reliable ? "有命中" : "无先例";
    const wrong = r.reliable !== r.answerable ? " ✗" : "  ";
    console.log(`${r.coverage.toFixed(2)}   ${r.similarity.toFixed(3)}  ${verdict}${wrong}  ${(r.answerable ? "有答案·" : "无答案·") + r.note.padEnd(6, "　")} ${r.query}`);
  }
  const score = (cov: number, sim: number) => {
    const kept = rows.filter((r) => r.answerable && judge(r, cov, sim)).length;
    const rejected = rows.filter((r) => !r.answerable && !judge(r, cov, sim)).length;
    return { kept, rejected };
  };
  const nAns = answerable.length;
  const { kept, rejected } = score(MIN_COVERAGE, MIN_SIMILARITY);
  console.log(`\n有答案的判成有命中 ${kept}/${nAns}，没答案的判成无先例 ${rejected}/${NO_ANSWER.length}`);

  // 门槛扫一遍：相似度门槛越低，有答案的保住越多，但没答案的也越容易被当成有命中
  console.log("\n相似度门槛扫描（覆盖率门槛固定 " + MIN_COVERAGE + "）：");
  for (const sim of [0.5, 0.54, 0.58, 0.6, 0.62, 0.64, 0.68]) {
    const s = score(MIN_COVERAGE, sim);
    console.log(`  ${sim.toFixed(2)}${sim === MIN_SIMILARITY ? "←" : " "} 有答案保住 ${s.kept}/${nAns}  没答案拒掉 ${s.rejected}/${NO_ANSWER.length}`);
  }
  console.log("覆盖率门槛扫描（相似度门槛固定 " + MIN_SIMILARITY + "）：");
  for (const cov of [0.3, 0.35, 0.4, 0.45, 0.5, 0.6]) {
    const s = score(cov, MIN_SIMILARITY);
    console.log(`  ${cov.toFixed(2)}${cov === MIN_COVERAGE ? "←" : " "} 有答案保住 ${s.kept}/${nAns}  没答案拒掉 ${s.rejected}/${NO_ANSWER.length}`);
  }
  // 向量模型不可用时只剩覆盖率：看看单靠它能不能分开，分不开就说明降级时不该拦
  console.log("只看覆盖率（向量模型不可用时的情况）：");
  for (const cov of [0.2, 0.3, 0.35, 0.4, 0.45]) {
    const s = score(cov, Infinity);
    console.log(`  ${cov.toFixed(2)}  有答案保住 ${s.kept}/${nAns}  没答案拒掉 ${s.rejected}/${NO_ANSWER.length}`);
  }
  console.log("  → 怎么调都顾此失彼，所以向量模型不可用时不做拒答判断，照常返回、提示模型自己核对");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
