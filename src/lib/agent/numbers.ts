// 从一段中文报告里找出数字、日期、时间，并判断它们能不能在工具返回里找到来源。
// 发布前自检（review.ts）和日志评分（scripts/eval-log.ts）共用这一套规则，两边的判定口径一致。

const SUP: Record<string, string> = { "⁻": "-", "⁰": "0", "¹": "1", "²": "2", "³": "3", "⁴": "4", "⁵": "5", "⁶": "6", "⁷": "7", "⁸": "8", "⁹": "9" };

/** 设备号、批次号、文档号、产品型号、Bin 号里的数字不是「数据」，先盖掉（换成等长空格，保持位置不变） */
const ID_PATTERNS = [
  /\b\d*[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+/g, // ETCH-07、FR-7C-B2、SOP-ETCH-012、FA-2025-031、8D-20261125-85
  /N3B\d{3}/gi,
  /\bD\d[a-z]?\b/g, // D1b、D4
  /LPDDR\d+X?/gi,
  /\d+\s*Gb\b/g,
  /Bin\s*\d/gi,
  /§\s*\d+(?:\.\d+)*/g, // 章节号 §3.2
];
const blank = (s: string) => " ".repeat(s.length);
export function maskIds(s: string) {
  for (const re of ID_PATTERNS) s = s.replace(re, blank);
  return s;
}

export interface Token {
  kind: "number" | "date" | "time";
  raw: string;
  index: number;
  value: number;
  decimals: number;
  sci: boolean;
  percent: boolean;
  /** 日期统一成 MM-DD，时间是 HH:MM。「9 月 28 日」「2026 年 10 月 7 日」这种带空格的写法也认 */
  key: string;
}

const FULL_DATE = /(20\d{2})(?:[-/.]|\s*年\s*)(\d{1,2})(?:[-/.]|\s*月\s*)(\d{1,2})(?:\s*日)?/g;
// 10-14 两边可以挨着斜杠（「09-29/10-03」是两个日期）；10/14 两边不能再有斜杠（「slot 2/6/10/14」是片号）
const SHORT_DATE = /(?<![\d.\-])(\d{1,2})\s*月\s*(\d{1,2})(?:\s*日)?|(?<![\w.\-])(0[1-9]|1[0-2])-(\d{2})(?![\d.\-])|(?<![\w.\-/])(0[1-9]|1[0-2])\/(\d{2})(?![\d.\-/])/g;
const TIME = /(?<![\d:])([01]?\d|2[0-3]):([0-5]\d)(?![\d:])/g;
const NUMBER = /(?<![\w.])(\d+(?:\.\d+)?)(?:\s*[×xX*]\s*10\s*\^?\s*([⁻−-]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+|[−-]?\d+)|[eE]([+−-]?\d+))?(\s*%)?/g;

const mmdd = (m: string, d: string) => `${m.padStart(2, "0")}-${d.padStart(2, "0")}`;

/** 把一段文字里的日期、时间、数字都找出来 */
export function tokenize(text: string): Token[] {
  const out: Token[] = [];
  let s = maskIds(text.replace(/−/g, "-"));
  const take = (re: RegExp, make: (m: RegExpExecArray) => Token | null) => {
    s = s.replace(re, (...args) => {
      const m = args.slice(0, -2) as unknown as RegExpExecArray;
      m.index = args[args.length - 2] as number;
      const tok = make(m);
      if (tok) out.push(tok);
      return blank(m[0]);
    });
  };
  const base = { value: 0, decimals: 0, sci: false, percent: false };
  take(FULL_DATE, (m) => ({ ...base, kind: "date", raw: m[0], index: m.index, key: mmdd(m[2], m[3]) }));
  take(SHORT_DATE, (m) => {
    const [mo, d] = m[1] ? [m[1], m[2]] : m[3] ? [m[3], m[4]] : [m[5], m[6]];
    if (+mo < 1 || +mo > 12 || +d < 1 || +d > 31) return null;
    return { ...base, kind: "date", raw: m[0], index: m.index, key: mmdd(mo, d) };
  });
  take(TIME, (m) => ({ ...base, kind: "time", raw: m[0], index: m.index, key: `${m[1].padStart(2, "0")}:${m[2]}` }));
  for (const m of s.matchAll(NUMBER)) {
    const mant = m[1];
    const decimals = mant.includes(".") ? mant.split(".")[1].length : 0;
    const expRaw = m[2] ? [...m[2]].map((c) => SUP[c] ?? (c === "−" ? "-" : c)).join("") : m[3]?.replace("−", "-");
    const value = expRaw !== undefined ? +mant * 10 ** +expRaw : +mant;
    out.push({ kind: "number", raw: m[0].trim(), index: m.index!, value, decimals, sci: expRaw !== undefined, percent: !!m[4], key: "" });
  }
  return out.sort((a, b) => a.index - b.index);
}

/** 不值得追究来源的数字：25 以内的整数（片数、序号、天数），以及单独出现的年份 */
export const trivial = (t: Token) => t.kind === "number" && !t.sci && t.decimals === 0 && !t.percent && (t.value <= 25 || (t.value >= 2000 && t.value <= 2100));

/** 数字池：工具返回、知识库原文、用户提问里出现过的所有数字 */
export class Pool {
  nums = new Set<string>();
  dates = new Set<string>();
  times = new Set<string>();
  texts: string[] = [];

  addNumber(x: number) {
    if (!Number.isFinite(x)) return;
    x = Math.abs(x);
    if (x !== 0 && (x < 1e-4 || x >= 1e7)) {
      for (let d = 0; d <= 4; d++) this.nums.add(x.toExponential(d));
      return;
    }
    // 0.786 在报告里写成 78.6%，所以 x 和 x×100 都记。
    // 小数位数要和报告写法一致才算对上；四舍五入和直接截断两种写法都认（12.625 → 12.63 或 12.62）。
    // 整数只认原本就是整数的值：91.9 不算「92」的来源，否则 0~100 的整数几乎全能对上。
    for (const v of [x, x * 100]) {
      if (Math.abs(v - Math.round(v)) < 1e-9) this.nums.add(String(Math.round(v)));
      for (let d = 1; d <= 4; d++) {
        this.nums.add(v.toFixed(d));
        this.nums.add((Math.trunc(v * 10 ** d + 1e-9) / 10 ** d).toFixed(d));
      }
    }
  }

  addText(s: string) {
    this.texts.push(s);
    for (const t of tokenize(s)) {
      if (t.kind === "date") this.dates.add(t.key);
      else if (t.kind === "time") this.times.add(t.key);
      else this.addNumber(t.value);
    }
  }

  /** 递归收集 JSON 里的数字和文字；晶圆图的 bins 是一长串逐颗芯片的 Bin 号，不算数据 */
  walk(v: unknown, key = ""): void {
    if (typeof v === "number") this.addNumber(v);
    else if (typeof v === "string") {
      if (key === "bins" || /^\d{40,}$/.test(v)) return;
      this.addText(v);
    } else if (Array.isArray(v)) v.forEach((x) => this.walk(x, key));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) this.walk(x, k);
  }

  has(t: Token) {
    if (t.kind === "date") return this.dates.has(t.key);
    if (t.kind === "time") return this.times.has(t.key);
    if (t.sci) return this.nums.has(t.value.toExponential(t.decimals));
    return this.nums.has(t.decimals ? t.value.toFixed(t.decimals) : String(t.value));
  }
}

/** 句子里有这些词，说明作者已经注明是推断 / 估计，找不到原值也不算编造 */
export const HEDGE = /推断|推算|估算|估计|预计|假设|可能|约|大约|需.{0,12}确认|待.{0,12}验证|尚未验证|未经验证/;

/** 同一句里的两个数做加减乘除能得到它，就算「推算」：比如 91.2 − 78.63 = 12.6 个百分点、12.62 / 1.09 = 11.6 倍 */
export function derivable(t: Token, operands: number[]) {
  // 科学计数法的数按有效数字算误差：6.6×10⁻²⁴ 允许 ±0.05×10⁻²⁴，不能按绝对值 ±0.05，否则几乎任何两个数都能「算出」它
  const tol = t.sci ? (Math.abs(t.value) * 0.5 * 10 ** -t.decimals) / Number(t.raw.match(/\d+(?:\.\d+)?/)![0]) : 0.5 * 10 ** -t.decimals + 1e-9;
  for (let i = 0; i < operands.length; i++)
    for (let j = 0; j < operands.length; j++) {
      if (i === j) continue;
      const [a, b] = [operands[i], operands[j]];
      const cands = [a - b, a + b, b ? a / b : NaN, b ? (a / b) * 100 : NaN, b ? ((a - b) / b) * 100 : NaN];
      if (cands.some((c) => Number.isFinite(c) && Math.abs(Math.abs(c) - t.value) <= tol)) return true;
    }
  return false;
}

/** 按句切开：推算只认同一句里的数 */
export const sentences = (text: string) => text.split(/(?<=[。；;\n])/);

/** 截取 index 前后一小段，给人看「这个数在哪里」 */
export function context(text: string, index: number, len: number) {
  const a = Math.max(0, index - 12);
  const b = Math.min(text.length, index + len + 12);
  return (a > 0 ? "…" : "") + text.slice(a, b).replace(/\s+/g, " ") + (b < text.length ? "…" : "");
}

/** 逐句核对一段文字里的数字 / 日期：原值、推算、已标注推断、找不到来源 */
export function traceNumbers(text: string, pool: Pool) {
  const out = { total: 0, traced: 0, derived: [] as Located[], hedged: [] as Located[], untraced: [] as Located[] };
  let offset = 0;
  for (const sentence of sentences(text)) {
    const toks = tokenize(sentence);
    for (const t of toks) {
      // 参与推算的是同一句里的「其他」数：把它自己也算进去的话，句子里只要有个 0 或 1，X − 0、X ÷ 1 就能「算出」任何编造的 X
      const operands = toks.filter((o) => o.kind === "number" && o !== t).map((o) => o.value);
      if (trivial(t)) continue;
      out.total++;
      const at = { raw: t.raw, context: context(text, offset + t.index, t.raw.length) };
      if (pool.has(t)) out.traced++;
      else if (t.kind === "number" && derivable(t, operands)) out.derived.push(at);
      else if (HEDGE.test(sentence)) out.hedged.push(at);
      else out.untraced.push(at);
    }
    offset += sentence.length;
  }
  return out;
}
export interface Located {
  raw: string;
  context: string;
}

/**
 * 批次号后面这一段里写的「过站日期」：明确标了「过站」的日期优先（「过站日 10-15」「10-22 过站」），
 * 没标就取第一个日期，但跳过 CP / 投片日期、since、自 X 起这类查询区间，
 * 以及「10-13 至 10-18 窗口」这种区间两端——它们都不是这一批过问题工序的日期。
 * 发布前自检和评分脚本共用，免得一个说对、一个说错。
 */
export function passDateIn(seg: string): Token | null {
  const dates = tokenize(seg).filter((t) => t.kind === "date");
  const labeled = dates.find((t) => /过站[日期于为：:\s]*$/.test(seg.slice(Math.max(0, t.index - 8), t.index)) || /^\s*过站/.test(seg.slice(t.index + t.raw.length)));
  if (labeled) return labeled;
  const RANGE = /^\s*(?:至|到|~|～|—|–|-)\s*$/;
  return (
    dates.find((t, k) => {
      const around = seg.slice(Math.max(0, t.index - 6), t.index + t.raw.length + 6);
      if (/CP|投片|测试|入库|since|until|自|从|起|以来|截至|窗口|区间|期间/i.test(around)) return false;
      const next = dates[k + 1];
      const prev = dates[k - 1];
      if (next && RANGE.test(seg.slice(t.index + t.raw.length, next.index))) return false;
      if (prev && RANGE.test(seg.slice(prev.index + prev.raw.length, t.index))) return false;
      return true;
    }) ?? null
  );
}

/**
 * 把一句话按批次切段：从批次号到下一个批次号（或句末、「【来源：…】」）这一段，
 * 里面写的片号、过站日期都归这一批。发布前自检和评分脚本共用。
 */
export function lotSegments(text: string): { id: string; seg: string }[] {
  const marks = [...text.toUpperCase().matchAll(/N3B\d{3}/g)].map((m) => ({ id: m[0], at: m.index! }));
  return marks.map(({ id, at }, k) => {
    let end = k + 1 < marks.length ? marks[k + 1].at : text.length;
    const stop = text.slice(at, end).search(/[。；;\n【[]/);
    if (stop >= 0) end = at + stop;
    return { id, seg: text.slice(at + id.length, end) };
  });
}

/**
 * 一段里逐个列出的片号：「片号 1、4、7」「slot 3、6」「slot 2/6/10」「#3、#6」。写成范围（1~13）或省略写法（1,3,…,25）的不算。
 * 片号最多两位数：「片号 1、4，2026-10-22 过站」里的 2026 不能被当成下一个片号；
 * 后面跟着「片」的是片数：「slot 4,8,12，6 片」里的 6 不是片号。
 * total 是紧跟在后面的「共 N 片」，没写就是 null；隔着右括号的不算（「…22）共 25 片」是几批的合计）。
 * partial：前面写了「其中 / 包括」或后面跟着「等」，只是挑几片来说，不是完整清单。
 */
export function slotListsIn(seg: string): { slots: number[]; total: number | null; partial: boolean }[] {
  const out: { slots: number[]; total: number | null; partial: boolean }[] = [];
  for (const m of seg.matchAll(/(?:(?:片号|slot)\s*[:：为]?\s*#?|#)\s*\d{1,2}(?!\d)(?:\s*[,，、/]\s*#?\s*\d{1,2}(?!\d)(?!\s*片))+/gi)) {
    const end = m.index! + m[0].length;
    const after = seg.slice(end, end + 6);
    // 后面接省略号的是简写，不是完整清单：「slot 1,3,…,25」「片号 1、4、7…25」（日志 203811）
    if (/^\s*[,，、/]?\s*(?:[…⋯~～\-至到]|\.{2,})/.test(after) || /[…~～]/.test(m[0])) continue;
    const slots = [...new Set([...m[0].replace(/^(?:片号|slot)/i, "").matchAll(/\d+/g)].map((x) => +x[0]))];
    const total = seg.slice(end).match(/^[^。；;\n）)]{0,4}?(?:共\s*)?(\d+)\s*片/);
    const partial = /(?:其中|包括|包含)[^，,；;。]{0,6}$/.test(seg.slice(0, m.index)) || /^\s*等/.test(after);
    // 只挑了几片说的，后面的「共 N 片」是整批的片数（「1、4、7 等 9 片」），不拿来和列出的个数比
    out.push({ slots, total: total && !partial ? +total[1] : null, partial });
  }
  return out;
}

/**
 * 核对一段里每个片号列表。wants 是这一批可能的正确片号（同一批在两个腔体的结果里可能各有一份）。
 * 和某一份完全一致算对；只写了其中几片，如果标了「其中 / 包括」或同一段里另有一份完整清单，也算对
 * （「slot 2,6,10,14,18,22 共 6 片（其中 slot 2/10/14/18 已确认划伤）」）。
 * 发布前自检和评分脚本共用。
 */
export function checkSlotLists(seg: string, wants: number[][]) {
  const same = (a: number[], b: number[]) => a.length === b.length && b.every((x) => a.includes(x));
  const within = (a: number[], b: number[]) => a.every((x) => b.includes(x));
  const lists = slotListsIn(seg);
  const hasFull = lists.some((l) => wants.some((w) => same(l.slots, w)));
  return lists.map(({ slots, total, partial }) => {
    const exact = wants.find((w) => same(slots, w));
    const sub = wants.find((w) => within(slots, w));
    const ok = !!exact || (!!sub && (partial || hasFull));
    const want = exact ?? sub ?? wants[0];
    return {
      slots,
      total,
      ok,
      want,
      miss: ok ? [] : want.filter((x) => !slots.includes(x)),
      more: slots.filter((x) => !want.includes(x)),
    };
  });
}

// ---------- 知识库引用 ----------

/**
 * 报告里的知识库引用：文档编号，后面可能跟 §章节。
 * 多个章节可以用 / 或 、 隔开，后面的章节前面可以再写一个 §，比如
 * 「SOP-ETCH-012 §复机认证必检项 / §放行与豁免规则」和「… §A、§B」都算两个章节。
 * 「/」后面没有 § 的不拆：「§关键件更换附加要求：将聚焦环/静电卡盘更换设为卡点」里的「/」是正文，
 * 拆开会把「静电卡盘更换设为卡点」当成一个不存在的章节（日志 162508）。章节名到冒号为止，冒号后面是正文。
 */
const SEC = "[^\\]】）)(（，,；;。、\\n]+";
export const CITE = new RegExp(
  `\\b(FA-\\d{4}-\\d{3}|(?:SOP|MAN|MECH|OCAP)-[A-Z]+-[A-Z0-9]+)\\b(?:\\s*§\\s*(${SEC}(?:、\\s*§${SEC})*))?`,
  "g",
);

export function findCites(text: string) {
  const cites = new Map<string, { doc: string; section: string | null }>();
  for (const m of text.matchAll(CITE)) {
    // 拆开多个章节，并去掉每个章节前面多写的 §（不去掉的话会被当成「§§章节名」）
    const secs = m[2]
      ? m[2]
          .split(/\s*\/\s*(?=§)|、/)
          .map((x) => x.replace(/^\s*§/, "").split(/[：:]/)[0].trim())
          .filter(Boolean)
      : [null];
    for (const sec of secs) cites.set(`${m[1]}§${sec ?? ""}`, { doc: m[1], section: sec });
  }
  // 同一篇文档既有带章节的引用、又有光写编号的提及，只算带章节的
  for (const [k, c] of cites) if (!c.section && [...cites.values()].some((x) => x.doc === c.doc && x.section)) cites.delete(k);
  return [...cites.values()];
}

const norm = (x: string) => x.replace(/\s+/g, "");
const dCode = (x: string) => x.trim().match(/^D\d/)?.[0] ?? null;
/** 引用写的章节名和文档里的章节标题算不算同一个：允许只写前半截，或只写 D4 这样的编号 */
export function sameSection(cited: string, heading: string) {
  const [c, h] = [norm(cited), norm(heading)];
  return h.startsWith(c) || c.startsWith(h) || (!!dCode(cited) && dCode(cited) === dCode(heading));
}
