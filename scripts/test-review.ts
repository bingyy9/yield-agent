// 发布前自检（review.ts）的离线回归测试：不调大模型、不花钱，几秒跑完。
// 用法：npm run test:review        （只看失败的：npm run test:review -- --fail）
//
// 思路：真实用户的提问是随机的，没法一个个去试；但自检规则是确定的代码，可以穷举「模型可能怎么写」。
// 1. 先用离线回放跑出三个案例的标准答卷（工具调用 + 8D 草稿），当作「一个写对了的模型」
// 2. 换写法：同样正确的内容换成各种说法（日期 / 片号 / 百分比格式、对照组查询、追问、两批一起问……），自检必须 0 问题
// 3. 故意改错：漏批次、片号写错、数字编造、引用不存在的章节……，自检必须抓到
// 4. 多轮对话：追问时只拿这一轮的查询核对，退回次数每轮重新数；批次有问题才退回，引用、数字对不上只提示照常发布
// 5. 离线回放分流：各种问法（在制批、不存在的批次、只写数字、知识问题、两批一起问、追问、英文）都要走到对的分支，不能出现 undefined
// 6. 技能：提示词里只有目录，正文按需加载；加载过的不重发；手册里的数字不算数据来源
// 新问题暴露出自检误报或漏报时，先在这里补一条用例重现，再改 review.ts / numbers.ts，跑一遍确认没把别的用例改坏。

// 回放里为了模仿打字效果到处 sleep，测试时让定时器立即触发（向量模型加载也会因此直接超时，退回关键词检索，结果是确定的）
const realSetTimeout = globalThis.setTimeout;
(globalThis as unknown as { setTimeout: (fn: () => void) => unknown }).setTimeout = (fn) => realSetTimeout(fn, 0);

import { runReplay } from "../src/lib/agent/replay";
import { ledgerFromMessages, rejectionsSoFar, reviewReport, type LedgerCall, type ReportDraft } from "../src/lib/agent/review";
import { SYSTEM_PROMPT } from "../src/lib/agent/prompt";
import { listSkills } from "../src/lib/agent/skills";
import { runTool } from "../src/lib/agent/tools";
import type { ReviewIssue } from "../src/lib/agent/types";

interface Case {
  calls: LedgerCall[];
  draft: ReportDraft;
  prompt: string;
}

/** 跑一遍离线回放，记下它调用过的工具（重新执行一次拿到返回值）和最后发布的草稿 */
async function replay(prompt: string): Promise<Case> {
  const inputs: { name: string; input: Record<string, unknown> }[] = [];
  await runReplay(prompt, 0, (e) => e.type === "tool_call" && inputs.push({ name: e.name, input: e.input as Record<string, unknown> }), new AbortController().signal);
  const calls: LedgerCall[] = [];
  let draft: ReportDraft | null = null;
  for (const c of inputs) {
    if (c.name === "publish_8d_report") draft = c.input as unknown as ReportDraft;
    else calls.push(await call(c.name, c.input));
  }
  if (!draft) throw new Error(`回放「${prompt}」没有发布报告`);
  return { calls, draft, prompt };
}

async function call(name: string, input: Record<string, unknown>): Promise<LedgerCall> {
  const r = await runTool(name, input);
  return { name, input, ok: r.ok, output: r.ok ? r.output.forModel : { error: r.message } };
}

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));
/** 改草稿的一个副本 */
const edit = (d: ReportDraft, f: (d: ReportDraft) => void) => {
  const x = clone(d);
  f(x);
  return x;
};
const published: LedgerCall = { name: "publish_8d_report", input: {}, ok: true, output: { published: true, reportId: "8D-TEST" } };
const rejected: LedgerCall = { name: "publish_8d_report", input: {}, ok: true, output: { published: false, issues: [] } };
/** 把这些调用记到第 turn 轮（多轮对话里，账本的每次调用都带着它是第几轮提问时调的） */
const at = (calls: LedgerCall[], turn: number) => calls.map((c) => ({ ...c, turn }));

type Expect = "pass" | ReviewIssue["kind"];
interface Test {
  group: string;
  name: string;
  draft: ReportDraft;
  calls: LedgerCall[];
  texts: string[];
  expect: Expect;
}

async function buildTests(): Promise<Test[]> {
  const etch = await replay("N3B421 良率为什么低");
  const cmp = await replay("N3B409 良率为什么低");
  const dep = await replay("N3B412 良率为什么低");
  const t: Test[] = [];
  const add = (group: string, name: string, c: Pick<Case, "calls" | "prompt">, draft: ReportDraft, expect: Expect, texts = [c.prompt]) =>
    t.push({ group, name, draft, calls: c.calls, texts, expect });

  // ---------- 1. 标准答卷 ----------
  add("标准答卷", "ETCH 边缘环（N3B421）", etch, etch.draft, "pass");
  add("标准答卷", "CMP 划伤（N3B409）", cmp, cmp.draft, "pass");
  add("标准答卷", "DEP 中心团簇（N3B412）", dep, dep.draft, "pass");

  // ---------- 2. 换写法：内容都对，只是说法不同，必须 0 问题 ----------
  const W = "换写法（应通过）";
  const n425 = "N3B425";
  const d3Of = (d: ReportDraft, id: string) => d.d3_containment.findIndex((x) => x.includes(id));
  const setD3 = (id: string, text: string) => edit(etch.draft, (d) => void (d.d3_containment[d3Of(d, id)] = text));
  add(W, "片号写成「片号 1、4、7」", etch, setD3(n425, "扣留在制批 N3B425，片号 1、4、7、10、13、16、19、22、25，CP 前加严筛选"), "pass");
  add(W, "片号写成「slot 1/4/7」", etch, setD3(n425, "扣留在制批 N3B425（slot 1/4/7/10/13/16/19/22/25）"), "pass");
  add(W, "片号写成「#1,#4」+ 共 9 片", etch, setD3(n425, "N3B425：#1,#4,#7,#10,#13,#16,#19,#22,#25 共 9 片，全部扣留"), "pass");
  add(W, "片号写成「slot 1, 4, 7」英文逗号", etch, setD3(n425, "Hold N3B425 slot 1, 4, 7, 10, 13, 16, 19, 22, 25"), "pass");
  add(W, "过站日期写成「10 月 22 日」", etch, setD3(n425, "N3B425（10 月 22 日过站，片号 1、4、7、10、13、16、19、22、25）扣留"), "pass");
  add(W, "过站日期写成「2026/10/22」", etch, setD3(n425, "N3B425（2026/10/22 过站）扣留，片号 1、4、7、10、13、16、19、22、25"), "pass");
  add(W, "过站日期写成「10-22」", etch, setD3(n425, "N3B425 于 10-22 过站，扣留片号 1、4、7、10、13、16、19、22、25"), "pass");
  add(
    W,
    "D3 写总数：共 7 批 67 片，已测 2 批 21 片、在制 5 批 46 片",
    etch,
    edit(etch.draft, (d) => d.d3_containment.unshift("影响范围：共 7 批 67 片，其中已测 2 批 21 片、在制 5 批 46 片")),
    "pass",
  );
  add(
    W,
    "D3 写「5 个在制批次（列出 5 个）」",
    etch,
    edit(etch.draft, (d) => d.d3_containment.unshift("扣留 5 个在制批次（N3B425、N3B428、N3B433、N3B436、N3B442）")),
    "pass",
  );
  add(
    W,
    "「自 10 月 14 日复机以来」列出全部批次",
    etch,
    edit(etch.draft, (d) => d.d3_containment.unshift("自 10 月 14 日复机以来经过 C 腔的 N3B417、N3B421、N3B425、N3B428、N3B433、N3B436、N3B442 全部纳入围堵")),
    "pass",
  );
  add(
    W,
    "「已测 2 批（列出）共 21 片，在制 5 批 46 片」",
    etch,
    edit(etch.draft, (d) => d.d3_containment.unshift("已测 2 批（N3B417、N3B421）共 21 片，在制 5 批 46 片，合计受影响晶圆 67 片")),
    "pass",
  );
  // 日志 160116：批次号后面先写了异常窗口「10-13 至 10-18」，后面才是「过站日 10-15」
  const window412 = (pass: string) => edit(dep.draft, (d) => (d.d3_containment[0] = `受影响批次 N3B412（DEP-11 B 腔 2026-10-13 至 2026-10-18 窗口内 TiN 顶电极沉积过站，过站日 ${pass}）：扣留该批 13 片 slot 1、3、5、7、9、11、13、15、17、19、21、23、25 的 CP 判级`));
  add(W, "批次号后先写异常窗口「A 至 B」，再写「过站日」", dep, window412("2026-10-15"), "pass");
  add(W, "片号省略写成「slot 1,3,…,25」（日志 203811）", dep, edit(dep.draft, (d) => d.evidence.push("find_exposed_lots(DEP-11/B, 2026-10-13~2026-10-18)：仅 N3B412 一批 13 片（slot 1,3,…,25），无在制批次")), "pass");
  add(W, "片号省略写成「片号 1、4、7...25」", etch, setD3(n425, "扣留在制批 N3B425，片号 1、4、7...25，共 9 片"), "pass");
  add(W, "片号写成「片号 1、4、7 等 9 片」", etch, setD3(n425, "扣留在制批 N3B425 片号 1、4、7 等 9 片"), "pass");
  add(W, "过站日期写成「10/22」", etch, setD3(n425, "N3B425（10/22 过站）扣留，slot 1、4、7、10、13、16、19、22、25"), "pass");
  add(W, "设备日志时间写成「10-14 08:10」", etch, edit(etch.draft, (d) => d.evidence.push("10-14 08:10 更换聚焦环，13:40 有条件放行（query_equipment_log）")), "pass");
  add(W, "失效率写成小数 0.0779",etch, edit(etch.draft, (d) => (d.d2_problem = d.d2_problem.replace("7.79%", "0.0779"))), "pass");
  add(W, "倍数由同一句两个数算出（7.79 / 1.09）", etch, edit(etch.draft, (d) => d.evidence.push("Bin 7 失效率 7.79%，基线 1.09%，约为 7.1 倍")), "pass");
  add(W, "推算的数注明「推算」", etch, edit(etch.draft, (d) => d.evidence.push("按 13 片受影响推算，整批损失约 4.6 个百分点")), "pass");
  add(W, "引用写成「FA-2025-031 §D4」（整篇读过）", etch, edit(etch.draft, (d) => d.evidence.push("历史案例 FA-2025-031 §D4 根因分析 与本次机理一致")), "pass");
  // 日志 162508：章节名后面的正文里有「/」，不能当成第二个章节（那次模型读过 SOP-ETCH-012 全文）
  const etchSop = { ...etch, calls: [...etch.calls, await call("read_kb_document", { doc_id: "SOP-ETCH-012" })] };
  add(W, "引用章节后的正文里有「/」", etchSop, edit(etch.draft, (d) => d.d7_preventive.push("落实 SOP-ETCH-012 §关键件更换附加要求：在 PM 工单系统中将聚焦环/静电卡盘更换设为强制卡点；按 SOP-ETCH-012 §放行与豁免规则 取消值班工程师/设备工程师的豁免权限")), "pass");
  add(W, "一处引用两个章节「§A / §B」", etchSop, edit(etch.draft, (d) => d.evidence.push("[SOP-ETCH-012 §复机认证必检项 / §放行与豁免规则] 规定季化 50 片")), "pass");
  add(W, "lot_ids 写成小写 / 带空格", cmp, edit(cmp.draft, (d) => (d.lot_ids = [" n3b409 "])), "pass");
  add(
    W,
    "CMP：完整片号 + 「其中」挑几片",
    cmp,
    edit(cmp.draft, (d) => (d.d3_containment[0] = "共 1 批 6 片受影响：N3B409 片号 2、6、10、14、18、22 共 6 片（其中 2、10、14、18 已确认划伤）")),
    "pass",
  );

  // 查过好几次 find_exposed_lots：放宽日期找对照组、或者先查窄后查宽
  const wider = await call("find_exposed_lots", { tool_id: "DEP-11", chamber: "B", since: "2026-10-01" });
  add(W, "DEP：最后又放宽日期查了一次对照组", { ...dep, calls: [...dep.calls, wider] }, dep.draft, "pass");
  const narrow = await call("find_exposed_lots", { tool_id: "ETCH-07", chamber: "C", since: "2026-10-20" });
  add(W, "ETCH：最后又只查了 10-20 之后的在制批", { ...etch, calls: [...etch.calls, narrow] }, etch.draft, "pass");
  const otherChamber = await call("find_exposed_lots", { tool_id: "ETCH-07", chamber: "A", since: "2026-10-14" });
  add(W, "ETCH：顺手查了同机台 A 腔做对比", { ...etch, calls: [...etch.calls, otherChamber] }, etch.draft, "pass");

  // ---------- 3. 不同的提问方式 ----------
  const Q = "提问场景（应通过）";
  const mention = (d: ReportDraft, id: string) => edit(d, (x) => (x.d2_problem = `用户问的 ${id} 在受影响范围内。` + x.d2_problem));
  add(Q, "问 N3B417（同一根因的另一批）", etch, mention(etch.draft, "N3B417"), "pass", ["N3B417 良率为什么低"]);
  add(Q, "问在制批 N3B436 会不会受影响", etch, mention(etch.draft, "N3B436"), "pass", ["N3B436 会不会受影响？"]);
  add(Q, "问题里没写批次号", etch, etch.draft, "pass", ["最近哪个批次良率最差，原因是什么"]);
  add(Q, "英文提问", etch, etch.draft, "pass", ["why is n3b421 yield low"]);
  // 追问：第一轮发布了 ETCH 报告，第二轮问 N3B412
  const round1 = [...at(etch.calls, 0), { ...published, turn: 0 }];
  add(Q, "追问：第二轮问另一批（DEP）", { calls: [...round1, ...at(dep.calls, 1)], prompt: "" }, dep.draft, "pass", [etch.prompt, "那 N3B412 呢？"]);
  add(
    Q,
    "追问：第二轮的 DEP 报告顺带提到上一轮的 ETCH-07 腔体 C",
    { calls: [...round1, ...at(dep.calls, 1)], prompt: "" },
    edit(dep.draft, (d) => (d.d4_root_cause += "（和上一轮 ETCH-07 腔体 C 的聚焦环问题无关）")),
    "pass",
    [etch.prompt, "那 N3B412 呢？"],
  );
  add(Q, "追问：这一轮没再查，只是让把上一轮的报告改一下再发", { calls: round1, prompt: "" }, etch.draft, "pass", [etch.prompt, "把刚才的报告措辞改一下再发一次"]);
  // 两批一起问：两个腔体的结果都在账本里，报告同时处理两个根因
  const both = edit(etch.draft, (d) => {
    d.title = "ETCH-07 腔体 C 聚焦环与 DEP-11 腔体 B 喷淋头两起独立异常（N3B421、N3B412）";
    d.lot_ids = [...d.lot_ids, "N3B412"];
    d.d2_problem += " N3B412 良率 85.9%，Bin 4 失效率 7.17%，13 片中心团簇。";
    d.d3_containment.push(...dep.draft.d3_containment);
  });
  add(Q, "两批一起问，先单独出 ETCH 那份（只提 N3B417）", { calls: [...etch.calls, ...dep.calls], prompt: "" }, mention(etch.draft, "N3B417"), "pass", ["N3B417 和 N3B412 为什么良率低"]);
  add(Q, "两批一起问（两个根因写进一份报告）", { calls: [...etch.calls, ...dep.calls], prompt: "" }, both, "pass", ["N3B421 和 N3B412 为什么良率低"]);
  // 正常批次：没有设备根因，不查影响范围，D3 写明不需要围堵
  const normal = { calls: [await call("get_lot_summary", { lot_id: "N3B398" }), await call("analyze_wafer_maps", { lot_id: "N3B398" })], prompt: "N3B398 良率正常吗" };
  const normalDraft = (d3: string): ReportDraft => ({
    title: "N3B398 良率评估：正常波动",
    lot_ids: ["N3B398"],
    d2_problem: "N3B398 良率 91.9%，基线 91.2%，各 Bin 都在基线附近。",
    d3_containment: [d3],
    d4_root_cause: "晶圆图没有成片的空间模式，属于正常波动，没有设备根因。",
    evidence: ["Bin 7 失效率 1.09%，与基线持平（get_lot_summary）"],
    d5_corrective: ["无"],
    d7_preventive: ["继续常规 SPC 监控"],
  });
  for (const d3 of ["无需围堵，良率在正常波动范围内", "不需要扣留任何批次", "无需拦截，按正常流程放行", "暂不需要采取围堵措施", "不涉及围堵", "无需 hold 批次，正常放行", "不需要 D3 围堵"])
    add(Q, `正常批次，D3 写「${d3}」`, normal, normalDraft(d3), "pass");
  // 上一轮查过 ETCH-07 C 的影响范围，这一轮问的是正常批次：不能拿上一轮的 7 个批次来要求这份报告
  add(Q, "追问：第二轮问正常批次 N3B398", { calls: [...round1, ...at(normal.calls, 1)], prompt: "" }, normalDraft("无需围堵，良率在正常波动范围内"), "pass", [etch.prompt, "那 N3B398 呢？"]);

  // ---------- 4. 故意改错：必须抓到 ----------
  const E = "故意改错（应抓到）";
  add(E, "lot_ids 漏了在制批 N3B442", etch, edit(etch.draft, (d) => (d.lot_ids = d.lot_ids.filter((x) => x !== "N3B442"))), "lots");
  add(E, "lot_ids 多了对照组 N3B401", dep, edit(dep.draft, (d) => d.lot_ids.push("N3B401")), "lots");
  add(E, "N3B425 片号写成 3、6、9（抄成别的批）", etch, setD3(n425, "扣留在制批 N3B425 片号 3、6、9、12、15、18、21、24"), "lots");
  add(E, "N3B425 只列了 3 片又没说「其中」", etch, setD3(n425, "扣留在制批 N3B425 片号 1、4、7"), "lots");
  add(E, "片号带「等」但抄成别的批：3、6、9 等", etch, setD3(n425, "扣留在制批 N3B425 片号 3、6、9 等 9 片"), "lots");
  add(E, "列了 9 个片号却写共 8 片", etch, setD3(n425, "N3B425 片号 1、4、7、10、13、16、19、22、25 共 8 片扣留"), "lots");
  add(E, "总片数写错：共 7 批 66 片", etch, edit(etch.draft, (d) => d.d3_containment.unshift("影响范围：共 7 批 66 片")), "lots");
  add(E, "在制批数写错：在制 4 批", etch, edit(etch.draft, (d) => d.d3_containment.unshift("在制 4 批全部扣留")), "lots");
  add(E, "说 5 个在制批次却列了 4 个", etch, edit(etch.draft, (d) => d.d3_containment.unshift("扣留 5 个在制批次（N3B425、N3B428、N3B433、N3B436）")), "lots");
  add(E, "在制批 N3B442 在 D3 里没处置", etch, edit(etch.draft, (d) => (d.d3_containment = d.d3_containment.filter((x) => !x.includes("N3B442")))), "lots");
  add(E, "先写异常窗口、「过站日」写错（10-16）", dep, window412("2026-10-16"), "lots");
  add(E, "过站日期写错：N3B425 写成 10 月 21 日", etch, setD3(n425, "N3B425（10 月 21 日过站）扣留，片号 1、4、7、10、13、16、19、22、25"), "lots");
  add(E, "「自 10 月 20 日起」却列了 10-17 过站的 N3B417", etch, edit(etch.draft, (d) => d.d3_containment.unshift("自 10 月 20 日起经过 C 腔的 N3B417、N3B425 全部扣留")), "lots");
  add(E, "用户问的 N3B436 在标题和 D2 里都没提", etch, etch.draft, "lots", ["N3B436 会不会受影响？"]);
  add(E, "没查影响范围，D3 也没说不需要围堵", normal, normalDraft("继续观察"), "lots");
  add(E, "问在制批 N3B436，没查影响范围就写「无需围堵」", normal, edit(normalDraft("无需围堵"), (d) => (d.title = "N3B436 是否受影响")), "lots", ["N3B436 会不会受影响？"]);
  add(
    E,
    "问低良率的 N3B417，没查影响范围就写「无需围堵」",
    { calls: etch.calls.filter((c) => c.name !== "find_exposed_lots"), prompt: "" },
    edit(mention(etch.draft, "N3B417"), (d) => (d.d3_containment = ["无需围堵"])),
    "lots",
    ["N3B417 良率为什么低"],
  );
  add(E, "两批一起问，报告里一个都没提", etch, etch.draft, "lots", ["N3B436 和 N3B445 会不会受影响？"]);
  add(E, "追问改稿时漏了 N3B442（回头核对上一轮的查询）", { calls: round1, prompt: "" }, edit(etch.draft, (d) => (d.lot_ids = d.lot_ids.filter((x) => x !== "N3B442"))), "lots", [etch.prompt, "把刚才的报告措辞改一下再发一次"]);
  add(E, "有设备根因的报告却没查影响范围", { calls: etch.calls.filter((c) => c.name !== "find_exposed_lots"), prompt: etch.prompt }, etch.draft, "lots");
  add(E, "编造失效率 8.25%", etch, edit(etch.draft, (d) => (d.d2_problem = d.d2_problem.replace("7.79%", "8.25%"))), "number");
  add(E, "日期抄错 2026-09-13", etch, edit(etch.draft, (d) => (d.d4_root_cause = d.d4_root_cause.replace("10月14日", "2026-09-13"))), "number");
  add(E, "p 值抄错 6.6×10⁻²²", etch, edit(etch.draft, (d) => (d.evidence[2] = d.evidence[2].replace("10⁻²⁴", "10⁻²²"))), "number");
  add(E, "引用不存在的文档 SOP-ETCH-099", etch, edit(etch.draft, (d) => d.evidence.push("[SOP-ETCH-099 §放行规则] 规定季化 50 片")), "cite");
  add(E, "引用不存在的章节 SOP-ETCH-012 §附录Z", etch, edit(etch.draft, (d) => d.evidence.push("[SOP-ETCH-012 §附录Z] 规定季化 50 片")), "cite");
  add(E, "「§A / §B」里第二个章节不存在", etchSop, edit(etch.draft, (d) => d.evidence.push("[SOP-ETCH-012 §复机认证必检项 / §附录Z] 规定季化 50 片")), "cite");
  add(E, "引用没检索过的文档 FA-2024-118", etch, edit(etch.draft, (d) => d.evidence.push("[FA-2024-118 §D4 根因分析] 机理类似")), "cite");
  return t;
}

// ---------- 5. 自检以外的环节：退回次数怎么数、哪些问题会退回、离线回放怎么分流 ----------
interface Check {
  group: string;
  name: string;
  /** 通过返回 null，失败返回原因 */
  run: () => Promise<string | null>;
}

async function buildChecks(): Promise<Check[]> {
  const c: Check[] = [];
  const R = "退回次数（每轮重新数）";
  const twice = [
    { ...rejected, turn: 0 },
    { ...rejected, turn: 0 },
  ];
  const expectN = (want: number, got: number) => (got === want ? null : `应为 ${want}，实际 ${got}`);
  c.push({ group: R, name: "同一轮退回两次 → 2", run: async () => expectN(2, rejectionsSoFar({ calls: twice, texts: ["q1"] })) });
  c.push({ group: R, name: "上一轮退回两次，换了新问题 → 0", run: async () => expectN(0, rejectionsSoFar({ calls: twice, texts: ["q1", "q2"] })) });
  c.push({
    group: R,
    name: "从对话记录还原账本：工具结果不算新一轮，用户再说话才算",
    run: async () => {
      const call = (id: string) => ({ role: "assistant", content: [{ type: "tool_use", id, name: "list_lots", input: {} }] });
      const result = (id: string) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "{}" }] });
      const l = ledgerFromMessages([{ role: "user", content: "q1" }, call("a"), result("a"), call("b"), result("b"), { role: "user", content: "q2" }, call("c"), result("c")]);
      const turns = l.calls.map((x) => x.turn).join(",");
      return turns === "0,0,1" && l.texts.length === 2 ? null : `轮次应为 0,0,1，实际 ${turns}；texts ${l.texts.length} 条`;
    },
  });

  // 真正调一次发布工具：批次的问题会退回；引用、数字对不上只提示，照常发布，问题附在报告上
  const D = "发布工具：哪些问题会退回";
  const etch = await replay("N3B421 良率为什么低");
  const publish = async (draft: ReportDraft, calls = etch.calls) => {
    const r = await runTool("publish_8d_report", draft, { ledger: () => ({ calls, texts: [etch.prompt] }) });
    if (!r.ok) throw new Error(r.message);
    const out = r.output.forModel as { published: boolean };
    const view = r.output.view;
    return { published: out.published, review: view?.kind === "report" ? view.report.review : undefined, rejectedWith: view?.kind === "review" ? view.issues : [] };
  };
  c.push({
    group: D,
    name: "只有数字对不上（失效率编成 8.25%）→ 照常发布，数字标在报告上",
    run: async () => {
      const r = await publish(edit(etch.draft, (d) => (d.d2_problem = d.d2_problem.replace("7.79%", "8.25%"))));
      if (!r.published) return "被退回了，应照常发布";
      return r.review?.issues.some((x) => x.kind === "number" && x.text.includes("8.25")) ? null : "报告上没有标出 8.25% 待核对";
    },
  });
  c.push({
    group: D,
    name: "批次漏了 N3B442 → 退回，退回清单里没有数字提示",
    run: async () => {
      const draft = edit(etch.draft, (d) => {
        d.lot_ids = d.lot_ids.filter((x) => x !== "N3B442");
        d.d2_problem = d.d2_problem.replace("7.79%", "8.25%");
      });
      const r = await publish(draft);
      if (r.published) return "应退回，却发布了";
      return r.rejectedWith.every((x) => x.kind !== "number") ? null : "退回清单里混进了数字提示";
    },
  });
  c.push({
    group: D,
    name: "只有引用对不上（§附录Z）→ 照常发布，引用标在报告上",
    run: async () => {
      const r = await publish(edit(etch.draft, (d) => d.evidence.push("[SOP-ETCH-012 §附录Z] 规定季化 50 片")));
      if (!r.published) return "被退回了，应照常发布";
      return r.review?.issues.some((x) => x.kind === "cite" && x.text.includes("附录Z")) ? null : "报告上没有标出引用待核对";
    },
  });
  c.push({
    group: D,
    name: "退回一次后同样的批次问题原样还在 → 不再退回，照常发布并附上",
    run: async () => {
      const draft = edit(etch.draft, (d) => (d.lot_ids = d.lot_ids.filter((x) => x !== "N3B442")));
      const first = await publish(draft);
      if (first.published) return "第一次就应退回";
      const again: LedgerCall = { ...rejected, output: { published: false, issues: first.rejectedWith.map((x) => x.text) } };
      const r = await publish(draft, [...etch.calls, again]);
      if (!r.published) return "同样的问题又退回了一次";
      return r.review?.rounds === 1 && r.review.issues.some((x) => x.kind === "lots") ? null : "报告上没有附没改完的批次问题";
    },
  });
  c.push({
    group: D,
    name: "退回一次后冒出新的批次问题 → 照样退回，只列新问题",
    run: async () => {
      const draft = edit(etch.draft, (d) => (d.lot_ids = d.lot_ids.filter((x) => x !== "N3B442" && x !== "N3B436")));
      const old: LedgerCall = { ...rejected, output: { published: false, issues: ["上次的另一条问题"] } };
      const r = await publish(draft, [...etch.calls, old]);
      if (r.published) return "应退回，却发布了";
      return r.rejectedWith.every((x) => x.text !== "上次的另一条问题") ? null : "退回清单里混进了上次的问题";
    },
  });
  c.push({
    group: D,
    name: "批次问题退满 2 次还没改好 → 照常发布，没改完的附在报告上",
    run: async () => {
      const draft = edit(etch.draft, (d) => (d.lot_ids = d.lot_ids.filter((x) => x !== "N3B442")));
      const r = await publish(draft, [...etch.calls, rejected, rejected]);
      if (!r.published) return "退满了还在退回";
      return r.review?.rounds === 2 && r.review.issues.some((x) => x.kind === "lots") ? null : "报告上没有附没改完的批次问题";
    },
  });

  // 技能（skills/*/SKILL.md）：提示词里只有目录，正文要 load_skill 才给；加载过的不重发；手册里的数字不算数据来源
  const S = "技能：按需加载";
  c.push({
    group: S,
    name: "每份技能文件头完整，系统提示词里只有目录、没有正文",
    run: async () => {
      const skills = listSkills();
      if (skills.length < 3) return `只读到 ${skills.length} 份技能`;
      const missing = skills.filter((x) => !SYSTEM_PROMPT.includes(x.name) || !SYSTEM_PROMPT.includes(x.description)).map((x) => x.name);
      // 每份手册取正文里第一行非标题的内容（最多 20 字），不应该出现在提示词里；正文很短的技能也要能查
      const firstLine = (body: string) => body.split("\n").find((l) => l.trim() && !l.startsWith("#"))?.slice(0, 20) ?? body.slice(0, 20);
      const leaked = skills.filter((x) => SYSTEM_PROMPT.includes(firstLine(x.body))).map((x) => x.name);
      return [missing.length ? `提示词缺少目录：${missing.join("、")}` : "", leaked.length ? `正文混进了提示词：${leaked.join("、")}` : ""].filter(Boolean).join("；") || null;
    },
  });
  c.push({
    group: S,
    name: "load_skill 返回全文；技能名写错 → 参数校验失败",
    run: async () => {
      const r = await runTool("load_skill", { name: "8d-report" });
      if (!r.ok) return r.message;
      if (!(r.output.forModel as { instructions?: string }).instructions?.includes("D3")) return "没有返回手册全文";
      const bad = await runTool("load_skill", { name: "no-such-skill" });
      return !bad.ok && bad.code === "INVALID_INPUT" ? null : "写错的技能名没有被拦下";
    },
  });
  c.push({
    group: S,
    name: "同一次对话里第二次加载 → 不再发全文",
    run: async () => {
      const first = await call("load_skill", { name: "containment-scope" });
      const again = await runTool("load_skill", { name: "containment-scope" }, { ledger: () => ({ calls: [first], texts: ["q"] }) });
      if (!again.ok) return again.message;
      const out = again.output.forModel as { alreadyLoaded?: boolean; instructions?: string };
      return out.alreadyLoaded && !out.instructions ? null : "第二次加载又发了一遍全文";
    },
  });
  c.push({
    group: S,
    name: "离线回放：开头加载调查手册，查影响范围、发 8D 之前各加载对应手册",
    run: async () => {
      const names: string[] = [];
      await runReplay("N3B409 阵列不可修复的失效偏多，是不是 CMP 划伤？", 0, (e) => e.type === "tool_call" && names.push(e.name === "load_skill" ? `load_skill:${(e.input as { name: string }).name}` : e.name), new AbortController().signal);
      const want = [
        [0, "load_skill:yield-investigation"],
        [names.indexOf("find_exposed_lots") - 1, "load_skill:containment-scope"],
        [names.indexOf("publish_8d_report") - 1, "load_skill:8d-report"],
      ] as const;
      const bad = want.filter(([i, n]) => names[i] !== n).map(([, n]) => n);
      return bad.length ? `位置不对：${bad.join("、")}（实际顺序 ${names.join(" → ")}）` : null;
    },
  });
  c.push({
    group: S,
    name: "离线回放：正常批次只加载调查手册，不加载 8D 手册",
    run: async () => {
      const names: string[] = [];
      await runReplay("N3B398 良率怎么样", 0, (e) => e.type === "tool_call" && e.name === "load_skill" && names.push((e.input as { name: string }).name), new AbortController().signal);
      return names.join(",") === "yield-investigation" ? null : `加载了 ${names.join(",") || "（无）"}`;
    },
  });
  c.push({
    group: S,
    name: "手册里的数字不算来源：只在手册里出现的数字照样报出来",
    run: async () => {
      const fake: LedgerCall = { name: "load_skill", input: { name: "8d-report" }, ok: true, output: { skill: "8d-report", instructions: "放行前至少抽检 987.6 片" } };
      const draft = edit(etch.draft, (d) => (d.d2_problem += "按规范应抽检 987.6 片。"));
      const issues = reviewReport(draft, { calls: [...etch.calls, fake], texts: [etch.prompt] });
      return issues.some((x) => x.kind === "number" && x.text.includes("987.6")) ? null : "手册里的 987.6 被当成了数据来源";
    },
  });

  // 离线回放：随便问一句都不能出现 undefined、报错、自检退回；每类问题走到该走的分支
  const P = "离线回放分流";
  const routes: { q: string; turn?: number; has: string[]; publish: boolean }[] = [
    { q: "N3B417 良率掉到 80% 以下了，帮我查一下根因，出一份 8D", has: ["8D 草稿已生成"], publish: true },
    { q: "N3B409 阵列不可修复的失效偏多，是不是 CMP 划伤？", has: ["8D 草稿已生成"], publish: true },
    { q: "N3B412 中心区域漏电多，查一下是哪道工序", has: ["8D 草稿已生成"], publish: true },
    { q: "N3B436 会不会受影响？", has: ["N3B436 在本次影响范围内", "#3、#6"], publish: true },
    { q: "N3B445 会不会受影响？", has: ["N3B445 不在"], publish: true },
    { q: "N3B999 良率为什么低", has: ["没有找到批次 N3B999"], publish: false },
    { q: "421 批次良率为什么低", has: ["N3B421 良率"], publish: true },
    { q: "SOP 里抛光垫寿命上限是多少", has: ["只演示预设的批次调查流程"], publish: false },
    { q: "最近哪个批次良率最差，原因是什么", has: ["先从良率最低的 N3B417 查起"], publish: true },
    { q: "N3B417 和 N3B412 为什么良率低", has: ["N3B412 可以再单独问一次", "N3B412 不在"], publish: true },
    { q: "那 N3B436 呢", turn: 1, has: ["N3B436 在本次影响范围内"], publish: true },
    { q: "那这个呢", turn: 1, has: ["不能回答自由追问"], publish: false },
    { q: "N3B398 和 N3B445 怎么样", has: ["正常波动", "谈不上波及 N3B445"], publish: false },
    { q: "why is n3b421 yield low", has: ["8D 草稿已生成"], publish: true },
  ];
  for (const r of routes)
    c.push({
      group: P,
      name: `${r.turn ? "（追问）" : ""}${r.q}`,
      run: async () => {
        let text = "";
        const errors: string[] = [];
        let pub = false;
        await runReplay(
          r.q,
          r.turn ?? 0,
          (e) => {
            if (e.type === "text") text += e.delta;
            if (e.type === "error") errors.push(e.message);
            if (e.type === "tool_result" && e.name === "publish_8d_report" && e.ok) pub = true;
          },
          new AbortController().signal,
        );
        const bad = [
          ...errors.map((x) => `报错：${x}`),
          /undefined|NaN/.test(text) ? "输出里有 undefined / NaN" : "",
          text.includes("自检退回") ? "草稿被自检退回" : "",
          pub !== r.publish ? (r.publish ? "没有发布报告" : "不该发布报告却发布了") : "",
          ...r.has.filter((h) => !text.includes(h)).map((h) => `缺少「${h}」`),
        ].filter(Boolean);
        return bad.length ? bad.join("；") : null;
      },
    });
  return c;
}

(async () => {
  const onlyFail = process.argv.includes("--fail");
  const tests = await buildTests();
  let bad = 0;
  let total = 0;
  let group = "";
  const head = (g: string) => g !== group && console.log(`\n## ${(group = g)}`);
  for (const x of tests) {
    total++;
    const issues = reviewReport(x.draft, { calls: x.calls, texts: x.texts });
    const ok = x.expect === "pass" ? issues.length === 0 : issues.some((i) => i.kind === x.expect);
    if (!ok) bad++;
    if (onlyFail && ok) continue;
    head(x.group);
    console.log(`${ok ? "✓" : "✗"} ${x.name}${x.expect === "pass" ? "" : `（应报 ${x.expect}）`}`);
    if (!ok || x.expect !== "pass") for (const i of issues) console.log(`    [${i.kind}] ${i.text}`);
  }
  for (const x of await buildChecks()) {
    total++;
    const why = await x.run();
    if (why) bad++;
    if (onlyFail && !why) continue;
    head(x.group);
    console.log(`${why ? "✗" : "✓"} ${x.name}${why ? `\n    ${why}` : ""}`);
  }
  console.log(`\n${total - bad}/${total} 通过`);
  process.exit(bad ? 1 : 0);
})();
