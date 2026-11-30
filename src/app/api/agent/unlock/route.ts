import { checkCode, clientIp, unlockLimit, waitText } from "@/lib/agent/access";

// 页面打开时弹出的口令框调这里核对口令。口令对了，浏览器把它存在本标签页里，之后每次在线请求都带上
export async function POST(request: Request) {
  const ip = clientIp(request);
  const wait = unlockLimit.wait(ip);
  if (wait) return Response.json({ error: `口令错误次数太多，${waitText(wait)}后再试。` }, { status: 429 });

  const body = (await request.json().catch(() => ({}))) as { code?: unknown };
  if (checkCode(body.code)) return Response.json({ ok: true });

  unlockLimit.take(ip);
  return Response.json({ error: "口令不对，请重新输入。" }, { status: 401 });
}
