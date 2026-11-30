import Anthropic from "@anthropic-ai/sdk";
import { connection } from "next/server";
import OpenAI from "openai";
import { MAX_PROMPT_CHARS, accessConfigured, checkCode, checkHistory, clientIp, liveLimit, waitText } from "@/lib/agent/access";
import { liveBackend } from "@/lib/agent/backend";
import { COMPAT, runCompat } from "@/lib/agent/compat";
import { LIVE_MODEL, runLive } from "@/lib/agent/live";
import { Meter } from "@/lib/agent/pricing";
import { runReplay } from "@/lib/agent/replay";
import type { AgentEvent } from "@/lib/agent/types";

export const maxDuration = 300;

interface Body {
  prompt: string;
  history?: unknown[];
  turn?: number;
  /** 用户在页头选了「在线」才为 true；默认离线回放 */
  live?: boolean;
  /** 在线模式的访问口令（页面打开时口令框里输入的） */
  code?: string;
}

function describe(err: unknown) {
  if (err instanceof Anthropic.AuthenticationError) return "API key 无效，请检查 .env.local 中的 ANTHROPIC_API_KEY。";
  if (err instanceof Anthropic.RateLimitError) return "请求过于频繁，被限流了，稍后再试。";
  if (err instanceof Anthropic.NotFoundError) return `模型 ${LIVE_MODEL} 不可用，请检查 CLAUDE_MODEL。`;
  if (err instanceof Anthropic.APIError) return `Claude API 错误（${err.status ?? "网络"}）：${err.message}`;
  if (err instanceof OpenAI.AuthenticationError) return "API key 无效，请检查 .env.local 中的 LLM_API_KEY。";
  if (err instanceof OpenAI.RateLimitError) return "请求过于频繁或额度不足，稍后再试，或到模型控制台检查余额。";
  if (err instanceof OpenAI.NotFoundError) return `模型 ${COMPAT?.model} 不可用，请检查 LLM_MODEL 和 LLM_BASE_URL。`;
  if (err instanceof OpenAI.APIError) return `模型 API 错误（${err.status ?? "网络"}）：${err.message}`;
  return err instanceof Error ? err.message : String(err);
}


// 页面加载时问一次：在线模式能不能用、用的是哪个模型
// liveModel 为 null 表示服务端没配模型 Key 或没配口令（ACCESS_CODE），只能离线回放
// connection() 让它每次请求时现算，而不是构建时就定死，这样改了 .env.local 只要重启、不用重新构建
export async function GET() {
  await connection();
  const model = liveBackend()?.model ?? null;
  return Response.json({ liveModel: accessConfigured() ? model : null, reason: !model ? "noKey" : !accessConfigured() ? "noCode" : null });
}

export async function POST(request: Request) {
  const body = (await request.json().catch(() => ({}))) as Body;
  const prompt = (body.prompt ?? "").trim();
  if (!prompt) return Response.json({ error: "prompt 不能为空" }, { status: 400 });

  // 默认离线回放；用户选了在线、并且服务端配了 Key，才调大模型
  const be = (body.live && liveBackend()) || { kind: "replay" as const, model: "离线回放" };

  // 在线模式花的是真钱：先核对口令，再看长度和频率。这几道检查都在调模型之前，不通过就一分钱不花
  if (be.kind !== "replay") {
    if (!checkCode(body.code)) return Response.json({ error: "在线模式需要访问口令，口令不对或已失效，请重新输入。" }, { status: 401 });
    if (prompt.length > MAX_PROMPT_CHARS) return Response.json({ error: `问题太长了，请控制在 ${MAX_PROMPT_CHARS} 字以内。` }, { status: 400 });
    const bad = checkHistory(body.history);
    if (bad) return Response.json({ error: bad }, { status: 400 });
    const wait = liveLimit.take(clientIp(request));
    if (wait) return Response.json({ error: `在线模式调用太频繁了，${waitText(wait)}后再试；也可以先切到离线回放。` }, { status: 429 });
  }
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      const emit = (e: AgentEvent) => {
        try {
          controller.enqueue(encoder.encode(JSON.stringify(e) + "\n"));
        } catch {
          // 客户端已断开
        }
      };
      emit({ type: "mode", mode: be.kind === "replay" ? "replay" : "live", model: be.model });
      // 计价器：每调一次模型记一笔，结束时把总账发给页面、写进服务器日志
      const meter = new Meter(be.model);
      const t0 = Date.now();
      let outcome: "done" | "error" | "aborted" = "done";
      try {
        if (be.kind === "claude") {
          const history = [...((body.history ?? []) as Anthropic.Beta.BetaMessageParam[]), { role: "user" as const, content: prompt }];
          await runLive(history, emit, request.signal, meter);
        } else if (be.kind === "compat") {
          const history = [...((body.history ?? []) as OpenAI.Chat.Completions.ChatCompletionMessageParam[]), { role: "user" as const, content: prompt }];
          await runCompat(history, emit, request.signal, meter);
        } else {
          await runReplay(prompt, body.turn ?? 0, emit, request.signal);
        }
      } catch (err) {
        if (!request.signal.aborted) emit({ type: "error", message: describe(err) });
        outcome = "error";
      }
      if (request.signal.aborted) outcome = "aborted";
      const usage = meter.event();
      emit(usage);
      // 只记在线模式：离线回放不花钱。一行一条 JSON，pm2 logs 里 grep "[usage]" 就能看到每次调查的成本
      if (be.kind !== "replay") {
        console.log(
          "[usage] " +
            JSON.stringify({
              time: new Date().toISOString(),
              ip: clientIp(request),
              turn: body.turn ?? 0,
              prompt: prompt.slice(0, 60),
              outcome,
              seconds: Math.round((Date.now() - t0) / 100) / 10,
              ...usage,
              type: undefined,
              cny: usage.cny === null ? null : Math.round(usage.cny * 1e4) / 1e4,
            }),
        );
      }
      emit({ type: "done" });
      try {
        controller.close();
      } catch {}
    },
  });

  return new Response(stream, {
    // X-Accel-Buffering: 让 Nginx 反向代理不要攒着整段响应再发，否则流式效果会消失
    headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" },
  });
}
