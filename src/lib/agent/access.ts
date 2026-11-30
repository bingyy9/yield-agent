import { createHash, timingSafeEqual } from "node:crypto";

// 在线模式的门槛：口令 + 按 IP 限流 + 对话记录长度上限。
// 离线回放不花钱，不受这些限制。

/** 口令存在服务器的 .env.local（ACCESS_CODE），不进代码仓库；没配口令时在线模式一律关闭 */
export function accessConfigured() {
  return !!process.env.ACCESS_CODE;
}

/** 比较口令。先各自算哈希再比，长度一致，比较耗时也不会泄露「前几位对了」 */
export function checkCode(code: unknown) {
  const expected = process.env.ACCESS_CODE;
  if (!expected || typeof code !== "string") return false;
  const h = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(h(code), h(expected));
}

/** 访问者 IP：线上经过 Nginx 转发，真实 IP 在 X-Real-IP / X-Forwarded-For 里；本机直连时都没有 */
export function clientIp(request: Request) {
  const h = request.headers;
  return h.get("x-real-ip") ?? h.get("x-forwarded-for")?.split(",")[0].trim() ?? "local";
}

/**
 * 滑动窗口限流：同一个 key 在 windowMs 内最多 max 次。
 * 记录放在进程内存里——服务器只跑一个 Node 进程，重启后清零，对演示足够。
 */
function limiter(max: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  return {
    /** 还没超限就记一次并返回 0；超限返回还要等多少秒 */
    take(key: string) {
      const now = Date.now();
      const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
      if (recent.length >= max) {
        hits.set(key, recent);
        return Math.ceil((recent[0] + windowMs - now) / 1000);
      }
      recent.push(now);
      hits.set(key, recent);
      return 0;
    },
    /** 只查不记：口令输错才算一次，所以先查、输错了再 take */
    wait(key: string) {
      const now = Date.now();
      const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
      return recent.length >= max ? Math.ceil((recent[0] + windowMs - now) / 1000) : 0;
    },
  };
}

const HOUR = 3600_000;
/** 每个 IP 每小时最多发多少轮在线对话（一次调查通常 1 轮，追问每次再算 1 轮），可用 LIVE_RATE_LIMIT 改 */
export const liveLimit = limiter(Number(process.env.LIVE_RATE_LIMIT) || 20, HOUR);
/** 每个 IP 10 分钟内最多输错 8 次口令，防止被程序挨个试 */
export const unlockLimit = limiter(8, 10 * 60_000);

/** 等待时间说成人话 */
export function waitText(seconds: number) {
  return seconds >= 60 ? `${Math.ceil(seconds / 60)} 分钟` : `${seconds} 秒`;
}

// 对话记录由浏览器保存、每轮整段发回来，服务端原样转给模型。
// 不设上限的话，别人可以伪造一大段记录，把这里当成免费的通用聊天接口。
// 一次正常调查（十几次工具调用 + 几轮追问）远小于这些上限。
export const MAX_PROMPT_CHARS = 2000;
export const MAX_HISTORY_MESSAGES = 300;
export const MAX_HISTORY_BYTES = 2_000_000;

export function checkHistory(history: unknown) {
  if (history == null) return null;
  if (!Array.isArray(history)) return "对话记录格式不对，点「新调查」重新开始。";
  if (history.length > MAX_HISTORY_MESSAGES || JSON.stringify(history).length > MAX_HISTORY_BYTES) return "这场对话太长了，点「新调查」重新开始。";
  return null;
}
