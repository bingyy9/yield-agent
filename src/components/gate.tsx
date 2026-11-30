"use client";
import { useEffect, useRef, useState } from "react";

// 打开页面时的口令框：输对口令进在线模式（调用真实大模型，花钱），不输口令也能直接用离线回放。
// 用浏览器原生 <dialog>：自带遮罩、键盘焦点锁在框内、按 Esc 关闭，不用自己写这些。
export function AccessGate({
  open,
  liveModel,
  notice,
  onUnlock,
  onSkip,
}: {
  open: boolean;
  liveModel: string;
  /** 打开时要先告诉用户的话，比如「口令已失效」 */
  notice: string | null;
  onUnlock: (code: string) => void;
  onSkip: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      setCode("");
      setError(notice);
      d.showModal();
    } else if (!open && d.open) d.close();
  }, [open, notice]);

  const submit = async () => {
    if (!code || checking) return;
    setChecking(true);
    try {
      const res = await fetch("/api/agent/unlock", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
      if (res.ok) return onUnlock(code);
      const d = (await res.json().catch(() => ({}))) as { error?: string };
      setError(d.error ?? `核对失败（${res.status}），请重试。`);
    } catch {
      setError("连不上服务器，请检查网络后重试。");
    } finally {
      setChecking(false);
    }
    // 输错了：清空重输
    setCode("");
    inputRef.current?.focus();
  };

  return (
    <dialog
      ref={ref}
      aria-labelledby="gate-title"
      // 按 Esc 等于选离线回放
      onCancel={(e) => {
        e.preventDefault();
        onSkip();
      }}
      className="m-auto w-[min(26rem,calc(100vw-2rem))] rounded-2xl bg-paper p-0 text-ink shadow-[0_24px_60px_-20px_rgba(27,36,48,0.45)] backdrop:bg-ink/45"
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        className="px-6 pt-6 pb-5"
      >
        <h2 id="gate-title" className="text-[17px] font-bold tracking-tight">
          输入访问口令
        </h2>
        <p className="mt-1.5 text-[13px] leading-relaxed text-ink-2">
          口令正确后进入在线模式，由 <span className="font-medium text-ink">{liveModel}</span> 自主调查，可以追问。每次调用都会产生模型费用。
        </p>

        <label htmlFor="gate-code" className="mt-5 block text-xs font-medium text-ink-2">
          口令
        </label>
        <input
          ref={inputRef}
          id="gate-code"
          type="password"
          autoComplete="current-password"
          autoFocus
          value={code}
          onChange={(e) => {
            setCode(e.target.value);
            if (error) setError(null);
          }}
          aria-invalid={!!error}
          aria-describedby={error ? "gate-error" : undefined}
          className={`mt-1.5 h-10 w-full rounded-lg border bg-white px-3 text-sm outline-none ${error ? "border-critical" : "border-line focus:border-ink/60"}`}
        />
        <p id="gate-error" role="alert" className="mt-1.5 min-h-[1.25rem] text-xs text-critical">
          {error}
        </p>

        <button
          type="submit"
          disabled={!code || checking}
          className="mt-1 h-10 w-full rounded-lg bg-ink text-sm font-medium text-white hover:bg-ink/85 disabled:bg-line disabled:text-muted"
        >
          {checking ? "核对中…" : "进入在线模式"}
        </button>

        <div className="mt-5 border-t border-line-soft pt-4">
          <button type="button" onClick={onSkip} className="text-sm font-medium text-ink underline decoration-line underline-offset-4 hover:decoration-ink">
            不用口令，使用离线回放
          </button>
          <p className="mt-1 text-xs leading-relaxed text-muted">按预置调查路线调用同一套工具，结果由数据算出；不调用大模型，不花钱，不支持自由追问。</p>
        </div>
      </form>
    </dialog>
  );
}
