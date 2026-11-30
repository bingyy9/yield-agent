// 一次调查花了多少钱：把两家接口返回的 token 用量统一记账，再按单价折成人民币。
// 单价写在下面的表里（每百万 token），各家会调价，以官网价格页为准；
// 和官网对不上时，在 .env.local 里用 PRICE_INPUT / PRICE_OUTPUT 等覆盖，不用改代码。
import type { AgentEvent } from "./types";

/** 一次或多次模型调用的 token 用量，四类分开记，因为单价不一样 */
export interface Tokens {
  /** 没命中缓存的输入（全价） */
  input: number;
  /** 命中缓存的输入（便宜很多：Claude 约 0.1 倍，DeepSeek 约 0.1 倍） */
  cacheHit: number;
  /** 写入缓存的输入（只有 Claude 单独计费，约 1.25 倍） */
  cacheWrite: number;
  /** 输出，含思考过程（思考也按输出计费，只是不一定显示出来） */
  output: number;
}

/** 每百万 token 的单价 */
interface Price {
  currency: "USD" | "CNY";
  input: number;
  output: number;
  cacheHit: number;
  cacheWrite: number;
}

const usd = (input: number, output: number, cacheHit = input / 10, cacheWrite = input * 1.25): Price => ({ currency: "USD", input, output, cacheHit, cacheWrite });
const cny = (input: number, output: number, cacheHit = input, cacheWrite = input): Price => ({ currency: "CNY", input, output, cacheHit, cacheWrite });

// 按模型名前缀匹配，取最长的那条（所以 claude-opus-5-5 不会被 claude-opus-5 抢走）。
// 默认值按 2026 年下半年的官网标价整理，属于「大概对」的参考价，上线前请到各家价格页核对一遍。
const PRICES: Record<string, Price> = {
  // Anthropic（美元）。缓存读 = 输入 × 0.1，缓存写（5 分钟）= 输入 × 1.25
  "claude-fable-5-1": usd(10, 50, 0.25),
  "claude-fable-5": usd(10, 50),
  "claude-opus-5-5": usd(4, 20, 0.2),
  "claude-opus-5": usd(5, 25),
  "claude-opus-4": usd(5, 25),
  "claude-sonnet-5": usd(2, 10),
  "claude-sonnet-4": usd(3, 15),
  "claude-haiku-4-5": usd(1, 5),
  // 国产模型（人民币）。命中缓存的输入各家都打折，没写的按输入全价算（宁可高估）
  deepseek: cny(2, 3, 0.2),
  "qwen-plus": cny(0.8, 2, 0.16),
  "qwen-max": cny(2.4, 9.6, 0.48),
  "glm-4": cny(2, 8, 0.4),
  hunyuan: cny(0.8, 2),
};

const num = (v: string | undefined) => (v && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : null);

/** 美元换人民币的汇率，可用 USD_CNY 覆盖 */
export function usdCny() {
  return num(process.env.USD_CNY) ?? 7.1;
}

/**
 * 查某个模型的单价。.env.local 里配了 PRICE_INPUT 和 PRICE_OUTPUT（元 / 百万 token）就以它为准——
 * 服务器同一时间只接一家模型，所以环境变量里的单价就是「当前这个模型」的单价。
 * 查不到返回 null：照样记 token，只是算不出金额。
 */
export function priceOf(model: string): Price | null {
  const input = num(process.env.PRICE_INPUT);
  const output = num(process.env.PRICE_OUTPUT);
  if (input !== null && output !== null) {
    return cny(input, output, num(process.env.PRICE_CACHE_HIT) ?? input, num(process.env.PRICE_CACHE_WRITE) ?? input);
  }
  const key = Object.keys(PRICES)
    .filter((k) => model.startsWith(k))
    .sort((a, b) => b.length - a.length)[0];
  return key ? PRICES[key] : null;
}

/** 按单价把用量折成人民币；没有单价返回 null */
export function costCny(model: string, t: Tokens): number | null {
  const p = priceOf(model);
  if (!p) return null;
  const raw = (t.input * p.input + t.cacheHit * p.cacheHit + t.cacheWrite * p.cacheWrite + t.output * p.output) / 1e6;
  return p.currency === "USD" ? raw * usdCny() : raw;
}

export type UsageEvent = Extract<AgentEvent, { type: "usage" }>;

/**
 * 一次调查的计价器：每调一次模型 add 一笔，结束时 event() 生成发给页面的 usage 事件。
 * 按「实际干活的模型」计价——Claude 降级到备用模型时，那一步按备用模型的单价算。
 */
export class Meter {
  readonly tokens: Tokens = { input: 0, cacheHit: 0, cacheWrite: 0, output: 0 };
  calls = 0;
  private cny = 0;
  private priced = true;
  private models = new Set<string>();
  /** 有一步的用量没拿到（中途停止、出错），总数只能算「至少」 */
  incomplete = false;

  constructor(private readonly model: string) {}

  add(model: string, t: Partial<Tokens>) {
    const step: Tokens = { input: t.input ?? 0, cacheHit: t.cacheHit ?? 0, cacheWrite: t.cacheWrite ?? 0, output: t.output ?? 0 };
    for (const k of Object.keys(step) as (keyof Tokens)[]) this.tokens[k] += step[k];
    this.calls += 1;
    this.models.add(model);
    const c = costCny(model, step);
    if (c === null) this.priced = false;
    else this.cny += c;
  }

  get total() {
    const t = this.tokens;
    return t.input + t.cacheHit + t.cacheWrite + t.output;
  }

  event(): UsageEvent {
    return {
      type: "usage",
      model: this.models.size ? [...this.models].join(" + ") : this.model,
      calls: this.calls,
      ...this.tokens,
      total: this.total,
      cny: this.priced ? this.cny : null,
      incomplete: this.incomplete,
    };
  }
}
