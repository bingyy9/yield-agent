// 花费日报：把服务器日志里的 [usage] 行按天加起来，看在线模式每天花了多少钱、哪几次调查最贵。
// 用法（在服务器上）：npm run cost [日志文件]
//   不传文件就读 pm2 的默认输出日志 ~/.pm2/logs/yield-agent-out.log
//   也可以接管道：pm2 logs yield-agent --nostream --lines 5000 | npm run cost -- -
// 只读日志，不调模型。金额是写日志那一刻按参考单价估的，以模型平台的账单为准。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

interface Row {
  time: string;
  ip: string;
  prompt: string;
  outcome: string;
  seconds: number;
  model: string;
  calls: number;
  total: number;
  cny: number | null;
  incomplete: boolean;
}

const arg = process.argv[2];
const file = arg ?? path.join(os.homedir(), ".pm2/logs/yield-agent-out.log");
const text = arg === "-" ? fs.readFileSync(0, "utf8") : fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
if (text === null) {
  console.error(`找不到日志文件 ${file}。在服务器上运行，或者把日志文件路径传进来。`);
  process.exit(1);
}

// pm2 可能在每行前面加时间前缀，所以从 "[usage] " 往后截
const rows: Row[] = [];
for (const line of text.split("\n")) {
  const i = line.indexOf("[usage] ");
  if (i < 0) continue;
  try {
    rows.push(JSON.parse(line.slice(i + 8)) as Row);
  } catch {
    // 被截断的行，跳过
  }
}
if (!rows.length) {
  console.log("日志里还没有 [usage] 记录：在线模式跑过调查之后才会有。");
  process.exit(0);
}

const yuan = (x: number) => `¥${x.toFixed(x >= 1 ? 2 : x >= 0.01 ? 3 : 4)}`;
const tok = (n: number) => n.toLocaleString("en-US");
// 日志里是 UTC 时间，按北京时间分天
const day = (iso: string) => new Date(Date.parse(iso) + 8 * 3600_000).toISOString().slice(0, 10);

const days = new Map<string, Row[]>();
for (const r of rows) days.set(day(r.time), [...(days.get(day(r.time)) ?? []), r]);

console.log("日期          次数   token          花费      平均每次");
let sum = 0;
let unpriced = 0;
for (const [d, rs] of [...days].sort()) {
  const cny = rs.reduce((a, r) => a + (r.cny ?? 0), 0);
  const miss = rs.filter((r) => r.cny === null).length;
  sum += cny;
  unpriced += miss;
  const total = rs.reduce((a, r) => a + r.total, 0);
  console.log(
    `${d}  ${String(rs.length).padStart(5)}  ${tok(total).padStart(13)}  ${yuan(cny).padStart(8)}  ${yuan(cny / Math.max(1, rs.length - miss)).padStart(8)}${miss ? `  （${miss} 次没有单价，没算进去）` : ""}`,
  );
}
console.log(`合计 ${rows.length} 次调查，约 ${yuan(sum)}${unpriced ? `（另有 ${unpriced} 次没有单价）` : ""}`);

console.log("\n最贵的 5 次：");
for (const r of rows.filter((r) => r.cny !== null).sort((a, b) => b.cny! - a.cny!).slice(0, 5)) {
  const flag = r.outcome !== "done" ? `［${r.outcome === "aborted" ? "中途停止" : "出错"}］` : "";
  console.log(`  ${yuan(r.cny!).padStart(8)}  ${tok(r.total).padStart(9)} token  ${r.calls} 次调用  ${r.seconds}s  ${r.model}  ${flag}${r.prompt}`);
}
