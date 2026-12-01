"use client";
import { useEffect, useRef, useState } from "react";
import { BINS } from "@/lib/fab/core";
import { highlightMask } from "@/lib/rag/tokenize";
import type { KbDocType, KbDocument, KbHit } from "@/lib/rag/types";
import { blocksPublish, type Report8D, type ReviewIssue, type ToolView } from "@/lib/agent/types";
import { BinPareto, CommonalityChart, DataTable, EventTimeline, Figure, MetrologyChart, RadialProfile, Swatch, WaferYieldStrip } from "./charts";
import { mdShort, pct } from "./format";
import { MiniWafer } from "./wafer";

export type SelectWafer = (lotId: string, slot: number) => void;

export function ToolViewBody({ view, onSelectWafer, selected }: { view: ToolView; onSelectWafer: SelectWafer; selected: { lotId: string; slot: number } | null }) {
  switch (view.kind) {
    case "lots":
      return <LotsView lots={view.lots} baseline={view.baseline} />;
    case "lotSummary":
      return (
        <div className="grid gap-6 lg:grid-cols-2">
          <BinPareto pareto={view.pareto} />
          <WaferYieldStrip waferYields={view.waferYields} baseline={view.baseline} />
        </div>
      );
    case "waferMaps":
      return (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
          <PatternGallery view={view} onSelectWafer={onSelectWafer} selected={selected} />
          <RadialProfile radial={view.radial} bin={view.focusBin} />
        </div>
      );
    case "commonality":
      return <CommonalityChart rows={view.rows} criterion={view.criterion} wafers={view.wafers} bad={view.bad} />;
    case "events":
      return <EventTimeline events={view.events} from={view.from} to={view.to} />;
    case "metrology":
      return <MetrologyChart param={view.param} points={view.points} splitDate={view.splitDate} tool={view.tool} />;
    case "knowledge":
      return <KnowledgeView view={view} />;
    case "document":
      return <DocumentView doc={view.doc} />;
    case "exposure":
      return <ExposureView view={view} />;
    case "review":
      return <ReviewView issues={view.issues} attempt={view.attempt} max={view.max} />;
    case "report":
      return <ReportCard report={view.report} />;
    case "skill":
      return <SkillView view={view} />;
  }
}

// ---------- 批次清单 ----------

function LotsView({ lots, baseline }: { lots: Extract<ToolView, { kind: "lots" }>["lots"]; baseline: number }) {
  const tested = lots.filter((l) => l.yield != null);
  return (
    <Figure
      title={`批次清单（${lots.length} 批，已测 ${tested.length} 批）`}
      note={`良率条形从 60% 起，竖线为基线 ${pct(baseline)}`}
      table={<DataTable head={["批次", "状态", "当前工序", "CP 日期", "良率"]} rows={lots.map((l) => [l.id, l.status, l.currentStep, l.cpDate ?? "未测", l.yield == null ? "未测" : pct(l.yield)])} />}
    >
      <div className="grid gap-x-6 gap-y-1 sm:grid-cols-2">
        {lots.map((l) => {
          const low = l.yield != null && l.yield < baseline - 0.05;
          return (
            <div key={l.id} className="grid grid-cols-[4.2rem_minmax(0,1fr)_3.4rem] items-center gap-2 border-t border-line-soft py-1 text-xs">
              <span className={`num ${low ? "font-semibold text-ink" : "text-ink-2"}`}>{l.id}</span>
              {l.yield != null ? (
                <div className="relative h-2.5">
                  <div className="absolute inset-y-0 left-0 rounded-r-[4px]" style={{ width: `${((Math.max(l.yield, 0.6) - 0.6) / 0.4) * 100}%`, background: low ? "#a3241a" : "#8693a0" }} />
                  <div className="absolute -inset-y-0.5 w-0.5 bg-ink" style={{ left: `${((baseline - 0.6) / 0.4) * 100}%` }} />
                </div>
              ) : (
                <span className="truncate text-muted">在制，{l.currentStep}</span>
              )}
              <span className={`text-right num ${low ? "font-semibold text-critical" : "text-ink-2"}`}>{l.yield != null ? pct(l.yield) : ""}</span>
            </div>
          );
        })}
      </div>
    </Figure>
  );
}

// ---------- 晶圆图画廊：25 片缩略图，点击送到右侧主舞台 ----------

function PatternGallery({
  view,
  onSelectWafer,
  selected,
}: {
  view: Extract<ToolView, { kind: "waferMaps" }>;
  onSelectWafer: SelectWafer;
  selected: { lotId: string; slot: number } | null;
}) {
  const focus = view.focusBin;
  const tally = Object.entries(view.tally).sort((a, b) => b[1] - a[1]);
  return (
    <Figure
      title={`${view.lotId} 逐片晶圆图`}
      note="点击任一片，在右侧放大查看"
      legend={
        <>
          {focus && (
            <span className="flex items-center gap-1.5">
              <Swatch color={BINS[focus].color} /> {BINS[focus].name}
            </span>
          )}
          <span className="flex items-center gap-1.5">
            <Swatch color="#bdc7cd" /> 其他失效
          </span>
          <span className="flex items-center gap-1.5">
            <Swatch color="#e4e9eb" /> 良品
          </span>
        </>
      }
      table={
        <DataTable
          head={["槽位", "良率", "模式", "置信度"]}
          rows={view.wafers.map((w) => [`#${w.slot}`, pct(w.yield), w.kind, w.kind === "无明显模式" ? "" : pct(w.confidence, 0)])}
        />
      }
    >
      <div className="mb-3 flex flex-wrap gap-1.5 text-xs">
        {tally.map(([k, n]) => (
          <span key={k} className={`rounded-full px-2 py-0.5 ${k === "无明显模式" || k === "随机" ? "bg-line-soft text-ink-2" : "bg-ink text-white"}`}>
            {k} <span className="num">{n}</span>
          </span>
        ))}
      </div>
      <div className="grid grid-cols-5 gap-x-1.5 gap-y-2.5">
        {view.wafers.map((w) => {
          const patterned = w.kind !== "无明显模式" && w.kind !== "随机";
          const isSel = selected?.lotId === view.lotId && selected.slot === w.slot;
          return (
            <button
              key={w.slot}
              type="button"
              onClick={() => onSelectWafer(view.lotId, w.slot)}
              aria-pressed={isSel}
              aria-label={`槽位 ${w.slot}，良率 ${pct(w.yield)}，${w.kind}`}
              className={`group flex flex-col items-center rounded-md p-1 transition-colors ${isSel ? "bg-white ring-2 ring-ink" : "hover:bg-white"}`}
            >
              <MiniWafer source={{ kind: "bins", bins: w.bins, focus }} bg={isSel ? "#ffffff" : "#f4f6f7"} className="w-full max-w-20" />
              <span className="mt-1 flex w-full justify-between px-0.5 text-[10px] num">
                <span className="text-muted">#{w.slot}</span>
                <span className={w.yield < 0.8 ? "font-semibold text-critical" : "text-ink-2"}>{pct(w.yield, 0)}</span>
              </span>
              <span className={`w-full truncate px-0.5 text-left text-[10px] ${patterned ? "font-medium text-ink" : "text-muted"}`}>{w.kind}</span>
            </button>
          );
        })}
      </div>
    </Figure>
  );
}

// ---------- 知识库检索 ----------

const DOC_TYPE_STYLE: Record<KbDocType, string> = {
  "8D案例": "bg-ink text-white",
  SOP: "bg-[#dfe7ec] text-ink",
  设备手册: "bg-line-soft text-ink-2",
  失效机理: "border border-line text-ink-2",
};

function DocTypeChip({ type }: { type: KbDocType }) {
  return <span className={`shrink-0 rounded px-1.5 py-px text-[10px] font-medium ${DOC_TYPE_STYLE[type]}`}>{type}</span>;
}

// 把命中查询词的字符标出来（和服务端 BM25 用同一套分词）
function Highlighted({ text, query }: { text: string; query: string }) {
  const mask = highlightMask(text, query);
  const parts: { s: string; on: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const last = parts.at(-1);
    if (last && last.on === mask[i]) last.s += text[i];
    else parts.push({ s: text[i], on: mask[i] });
  }
  return (
    <>
      {parts.map((p, i) =>
        p.on ? (
          <mark key={i} className="rounded-[2px] bg-[#f3e3a6] px-px text-ink">
            {p.s}
          </mark>
        ) : (
          <span key={i}>{p.s}</span>
        ),
      )}
    </>
  );
}

function KnowledgeView({ view }: { view: Extract<ToolView, { kind: "knowledge" }> }) {
  const [reading, setReading] = useState<KbHit | null>(null);
  const [showWeak, setShowWeak] = useState(false);
  const r = view.relevance;
  const dialog = reading && <DocumentDialog docId={reading.docId} section={reading.section} query={view.query} onClose={() => setReading(null)} />;
  // 没有可靠命中：如实说没有先例，最接近的几段折叠起来给人自己判断
  if (r && !r.reliable) {
    const weak = view.weak ?? [];
    return (
      <div>
        <div className="rounded-lg border border-line bg-panel/60 px-3.5 py-3">
          <p className="text-[13px] font-semibold text-ink">知识库里没有可靠的先例</p>
          <p className="mt-1 text-xs leading-relaxed text-ink-2">
            排在最前面的几段，关键词覆盖率最高 <span className="num">{r.coverage.toFixed(2)}</span>（门槛 <span className="num">{r.minCoverage}</span>）
            {r.similarity != null && r.minSimilarity != null && (
              <>
                ，语义相似度最高 <span className="num">{r.similarity.toFixed(2)}</span>（门槛 <span className="num">{r.minSimilarity}</span>）
              </>
            )}
            ，都不够相关。这些片段没有交给 Agent，免得它拿不相干的案例凑「历史先例」。
          </p>
        </div>
        {weak.length > 0 && (
          <>
            <button
              type="button"
              onClick={() => setShowWeak(!showWeak)}
              aria-expanded={showWeak}
              className="mt-2 flex items-center gap-1.5 rounded px-1 py-0.5 text-xs text-muted hover:text-ink focus-visible:outline-2 focus-visible:outline-ink/40"
            >
              <Chevron open={showWeak} />
              最接近的 {weak.length} 段（相关性不足，仅供参考）
            </button>
            {showWeak && (
              <div className="mt-2 opacity-80">
                <HitList hits={weak} query={view.query} mode={view.mode} weak onRead={setReading} />
              </div>
            )}
          </>
        )}
        {dialog}
      </div>
    );
  }
  if (!view.hits.length) return <p className="text-xs text-muted">知识库里没有找到和「{view.query}」相关的内容。</p>;
  return (
    <div>
      <p className="mb-2.5 text-xs text-muted">
        {view.mode === "hybrid"
          ? "关键词与语义混合检索，按融合分排序。右侧是这一段在两路检索里各排第几。"
          : "向量模型不可用，本次只用了关键词检索，也没法判断这些片段是否真的相关（只看关键词覆盖率不准），请自己核对是不是同一机理。"}
        点一条展开原文，黄色是和查询重合的词。
      </p>
      <HitList hits={view.hits} query={view.query} mode={view.mode} onRead={setReading} />
      {dialog}
    </div>
  );
}

function HitList({ hits, query, mode, weak = false, onRead }: { hits: KbHit[]; query: string; mode: string; weak?: boolean; onRead: (h: KbHit) => void }) {
  const [open, setOpen] = useState<string | null>(weak ? null : (hits[0]?.chunkId ?? null));
  return (
    <div className="space-y-2">
      {hits.map((h, i) => {
        const isOpen = open === h.chunkId;
        return (
          <article key={h.chunkId} className={`rounded-lg border ${i === 0 && !weak ? "border-ink/25 bg-white" : "border-line-soft"}`}>
            <button
              type="button"
              onClick={() => setOpen(isOpen ? null : h.chunkId)}
              aria-expanded={isOpen}
              className="flex w-full flex-wrap items-center gap-x-2.5 gap-y-1.5 rounded-lg px-3.5 py-2.5 text-left hover:bg-panel/60 focus-visible:outline-2 focus-visible:outline-ink/40"
            >
              <Chevron open={isOpen} />
              <DocTypeChip type={h.type} />
              <span className="text-xs text-muted num">{h.docId}</span>
              <h4 className="min-w-0 flex-1 text-[13px] font-semibold text-ink">{h.title}</h4>
              <span className="text-xs text-ink-2">§{h.section}</span>
              <span className="flex gap-1.5">
                <RankTag label="关键词" rank={h.bm25Rank} />
                {mode !== "keyword" && <RankTag label="语义" rank={h.vectorRank} />}
              </span>
            </button>
            {isOpen && (
              <div className="border-t border-line-soft px-3.5 pb-3 pt-2">
                <p className="whitespace-pre-line text-xs leading-relaxed text-ink-2">
                  <Highlighted text={h.text} query={query} />
                </p>
                <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px] text-muted">
                  {h.date && <span>{h.date}</span>}
                  {h.pattern && (
                    <span>
                      {h.pattern}，Bin {h.bins?.join("、")}
                    </span>
                  )}
                  {h.similarity != null && (
                    <span>
                      语义相似度 <span className="num">{h.similarity.toFixed(2)}</span>
                    </span>
                  )}
                  <span>
                    关键词覆盖 <span className="num">{h.coverage?.toFixed(2) ?? "—"}</span>
                  </span>
                  <span>
                    融合分 <span className="num">{h.score.toFixed(4)}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => onRead(h)}
                    className="ml-auto rounded-md border border-line px-2.5 py-1 text-xs font-medium text-ink hover:bg-panel focus-visible:outline-2 focus-visible:outline-ink/40"
                  >
                    查看全文
                  </button>
                </div>
              </div>
            )}
          </article>
        );
      })}
    </div>
  );
}

function Chevron({ open }: { open: boolean }) {
  return (
    <svg viewBox="0 0 12 12" aria-hidden className={`size-3 shrink-0 text-muted transition-transform ${open ? "rotate-90" : ""}`}>
      <path d="M4.5 2.5 8 6l-3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

// 这一段在某一路检索里的名次；没进前 50 名就是「未命中」
function RankTag({ label, rank }: { label: string; rank: number | null }) {
  return (
    <span
      title={rank ? `${label}检索第 ${rank} 名` : `${label}检索没有命中`}
      className="rounded border border-line-soft bg-paper px-1.5 py-px text-[11px] text-ink-2"
    >
      {label} {rank ? <span className="num font-medium text-ink">#{rank}</span> : "未命中"}
    </span>
  );
}

// 同一篇文档只取一次，再点开直接用缓存
const docCache = new Map<string, Promise<KbDocument>>();
function fetchDocument(id: string) {
  let p = docCache.get(id);
  if (!p) {
    p = fetch(`/api/kb/${encodeURIComponent(id)}`).then(async (r) => {
      if (!r.ok) throw new Error(r.status === 404 ? `知识库里没有 ${id}` : `加载失败（HTTP ${r.status}），稍后再试`);
      return (await r.json()) as KbDocument;
    });
    p.catch(() => docCache.delete(id));
    docCache.set(id, p);
  }
  return p;
}

// 「查看全文」弹窗：用浏览器原生 <dialog>，自带 Esc 关闭、遮罩和焦点管理
function DocumentDialog({ docId, section, query, onClose }: { docId: string; section: string; query: string; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [state, setState] = useState<{ doc?: KbDocument; error?: string }>({});
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  useEffect(() => {
    let alive = true;
    fetchDocument(docId).then(
      (doc) => alive && setState({ doc }),
      (err: Error) => alive && setState({ error: err.message }),
    );
    return () => {
      alive = false;
    };
  }, [docId]);
  return (
    <dialog
      ref={ref}
      onClose={onClose}
      onClick={(e) => e.target === ref.current && ref.current.close()}
      aria-label={`${docId} 全文`}
      className="m-auto max-h-[85vh] w-[min(760px,calc(100vw-2rem))] overflow-hidden rounded-xl bg-transparent p-0 backdrop:bg-ink/40"
    >
      <div className="flex max-h-[85vh] flex-col overflow-hidden rounded-xl bg-white shadow-xl">
        {state.doc ? (
          <DocumentView doc={state.doc} query={query} focus={section} onClose={() => ref.current?.close()} />
        ) : (
          <div className="flex items-center justify-between gap-4 px-4 py-6 text-xs">
            <span className={state.error ? "text-critical" : "text-muted"}>{state.error ?? `正在打开 ${docId}…`}</span>
            <button type="button" autoFocus onClick={() => ref.current?.close()} className="rounded-md border border-line px-2.5 py-1 font-medium text-ink hover:bg-panel">
              关闭
            </button>
          </div>
        )}
      </div>
    </dialog>
  );
}

// 整篇文档。Agent 调用 read_kb_document 时直接显示；在弹窗里显示时会标出命中的章节并滚到那里
function DocumentView({ doc, query, focus, onClose }: { doc: KbDocument; query?: string; focus?: string; onClose?: () => void }) {
  const focusRef = useRef<HTMLElement>(null);
  useEffect(() => {
    focusRef.current?.scrollIntoView({ block: "start" });
  }, [doc]);
  return (
    <article className={onClose ? "flex min-h-0 flex-col" : "rounded-lg border border-line-soft bg-white"}>
      <header className="border-b border-line-soft px-4 py-3">
        <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
          <DocTypeChip type={doc.type} />
          <span className="text-xs text-muted num">{doc.id}</span>
          <h4 className="min-w-0 flex-1 text-sm font-semibold text-ink">{doc.title}</h4>
          {onClose && (
            <button
              type="button"
              autoFocus
              onClick={onClose}
              className="self-center rounded-md border border-line px-2.5 py-1 text-xs font-medium text-ink hover:bg-panel focus-visible:outline-2 focus-visible:outline-ink/40"
            >
              关闭
            </button>
          )}
        </div>
        <p className="mt-1 text-xs text-muted">
          {[doc.date, doc.module, doc.pattern && `${doc.pattern}，Bin ${doc.bins?.join("、")}`, doc.yieldImpact].filter(Boolean).join("，")}
        </p>
      </header>
      <div className={`space-y-3 overflow-y-auto px-4 py-3 ${onClose ? "min-h-0 flex-1" : "max-h-[28rem]"}`}>
        {doc.sections.map((s) => {
          const hit = s.heading === focus;
          return (
            <section key={s.heading} ref={hit ? focusRef : undefined} className={hit ? "-mx-2 scroll-mt-3 rounded-md bg-amber-soft/50 px-2 py-1.5" : ""}>
              <h5 className="text-xs font-semibold text-ink">
                §{s.heading}
                {hit && <span className="ml-2 font-normal text-warn">检索命中的章节</span>}
              </h5>
              <p className="mt-1 whitespace-pre-line text-xs leading-relaxed text-ink-2">{query ? <Highlighted text={s.text} query={query} /> : s.text}</p>
            </section>
          );
        })}
      </div>
    </article>
  );
}

// ---------- 技能手册 ----------

/** 按「## 」切成章节，第一行「# 标题」不重复显示 */
const skillSections = (body: string) =>
  body
    .split(/^## /m)
    .slice(1)
    .map((block) => {
      const nl = block.indexOf("\n");
      return { heading: block.slice(0, nl).trim(), text: block.slice(nl + 1).trim() };
    });

function SkillView({ view }: { view: Extract<ToolView, { kind: "skill" }> }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-lg border border-line-soft bg-white px-4 py-3">
      <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
        <span className="text-xs text-muted num">skills/{view.name}/SKILL.md</span>
        <h4 className="text-sm font-semibold text-ink">{view.title}</h4>
      </div>
      <p className="mt-1 text-xs leading-relaxed text-ink-2">什么时候用：{view.description}</p>
      {view.body === null ? (
        <p className="mt-2 text-xs text-muted">这份手册在本次对话前面已经加载过，没有再发一遍全文。</p>
      ) : (
        <>
          <button
            type="button"
            onClick={() => setOpen(!open)}
            aria-expanded={open}
            className="mt-2 flex items-center gap-1.5 rounded px-1 py-0.5 text-xs text-muted hover:text-ink focus-visible:outline-2 focus-visible:outline-ink/40"
          >
            <Chevron open={open} />
            手册全文（{view.body.length} 字，加载后才交给 Agent）
          </button>
          {open && (
            <div className="mt-2 max-h-[28rem] space-y-3 overflow-y-auto border-l-2 border-line pl-3">
              {skillSections(view.body).map((x) => (
                <section key={x.heading}>
                  <h5 className="text-xs font-semibold text-ink">{x.heading}</h5>
                  <p className="mt-1 whitespace-pre-line text-xs leading-relaxed text-ink-2">{x.text}</p>
                </section>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

// ---------- 影响范围 ----------

function ExposureView({ view }: { view: Extract<ToolView, { kind: "exposure" }> }) {
  const wafers = view.lots.reduce((s, l) => s + l.slots.length, 0);
  const wip = view.lots.filter((l) => l.status === "在制");
  const wipWafers = wip.reduce((s, l) => s + l.slots.length, 0);
  return (
    <div>
      <div className="mb-3 grid grid-cols-3 gap-px overflow-hidden rounded-lg bg-line-soft text-center">
        {[
          ["受影响批次", view.lots.length, "批"],
          ["受影响晶圆", wafers, "片"],
          ["在制待拦截", wipWafers, "片"],
        ].map(([k, v, u], i) => (
          <div key={k} className={`px-2 py-2.5 ${i === 2 && wipWafers ? "bg-[#f8e6e3]" : "bg-panel"}`}>
            <div className={`text-xl font-semibold num ${i === 2 && wipWafers ? "text-critical" : "text-ink"}`}>
              {v}
              <span className="ml-0.5 text-xs font-normal text-muted">{u}</span>
            </div>
            <div className="text-[11px] text-ink-2">{k}</div>
          </div>
        ))}
      </div>
      <p className="mb-2 text-xs text-muted">
        {view.tool} 腔体 {view.chamber}，自 {mdShort(view.since)} 起过站的晶圆
      </p>
      <DataTable
        head={["批次", "状态", "当前工序", "过站", "片数", "良率"]}
        rows={view.lots.map((l) => [
          <span key="id" className="font-medium text-ink">
            {l.lotId}
          </span>,
          l.status === "在制" ? (
            <span key="s" className="inline-flex items-center gap-1 font-medium text-critical">
              <span className="size-1.5 rounded-full bg-critical" />
              在制，需拦截
            </span>
          ) : (
            l.status
          ),
          l.currentStep,
          mdShort(l.date),
          l.slots.length,
          l.affectedYield == null ? "未测" : pct(l.affectedYield),
        ])}
      />
    </div>
  );
}

// ---------- 发布前自检 ----------

const REVIEW_KINDS: { kind: ReviewIssue["kind"]; title: string }[] = [
  { kind: "lots", title: "批次和影响范围" },
  { kind: "cite", title: "知识库引用" },
  { kind: "number", title: "数字来源" },
];

function IssueGroups({ issues }: { issues: ReviewIssue[] }) {
  return (
    <div className="space-y-3">
      {REVIEW_KINDS.map(({ kind, title }) => {
        const xs = issues.filter((x) => x.kind === kind);
        if (!xs.length) return null;
        return (
          <section key={kind}>
            <h5 className="text-xs font-semibold text-ink">
              {title} <span className="font-normal text-muted num">{xs.length}</span>
            </h5>
            <ul className="mt-1 space-y-1">
              {xs.map((x, i) => (
                <li key={i} className="relative pl-3.5 text-xs leading-relaxed text-ink-2 before:absolute before:top-[0.55em] before:left-0 before:size-1.5 before:rounded-full before:bg-warn">
                  {x.text}
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

/** 报告被发布前自检退回：列出问题，模型会照着改完再发 */
function ReviewView({ issues, attempt, max }: { issues: ReviewIssue[]; attempt: number; max: number }) {
  return (
    <div className="rounded-lg border border-amber/60 bg-amber-soft/40 px-3.5 py-3">
      <p className="text-[13px] font-semibold text-ink">报告没有发布，退回给模型修改</p>
      <p className="mt-0.5 mb-3 text-xs leading-relaxed text-ink-2">
        自动核对了报告里的批次和影响范围，下面这些和工具实际返回的数据对不上。这是第 <span className="num">{attempt}</span> 次退回，最多退回 <span className="num">{max}</span> 次。
      </p>
      <IssueGroups issues={issues} />
    </div>
  );
}

// ---------- 8D 报告 ----------

const SEVERITY: Record<Report8D["severity"], { bg: string; fg: string; label: string }> = {
  高: { bg: "#f8e6e3", fg: "#a3241a", label: "严重度 高" },
  中: { bg: "#f6ecd9", fg: "#8a5208", label: "严重度 中" },
  低: { bg: "#e6ebee", fg: "#52606d", label: "严重度 低" },
};

/** 自检结果分两类：批次没改完的（会退回，退满了或改了还在）；引用、数字对不上的（只提示，不退回） */
function splitReview(v: NonNullable<Report8D["review"]>) {
  return { unresolved: v.issues.filter(blocksPublish), notes: v.issues.filter((x) => !blocksPublish(x)) };
}

function reviewText(v: NonNullable<Report8D["review"]>) {
  const { unresolved, notes } = splitReview(v);
  const head = unresolved.length
    ? `退回 ${v.rounds} 次后仍有 ${unresolved.length} 处未改完，请人工核对`
    : v.rounds
      ? `通过（退回修改 ${v.rounds} 次）`
      : "通过";
  return notes.length ? `${head}；${notes.length} 处待人工核对` : head;
}

export function reportMarkdown(r: Report8D) {
  const list = (xs: string[]) => xs.map((x) => `- ${x}`).join("\n");
  return `# ${r.id} ${r.title}

- 严重度：${r.severity}
- 涉及批次：${r.lotIds.join("、")}
- 创建日期：${r.createdAt}
- 根因置信度：${Math.round(r.confidence * 100)}%
- 起草：FAgent（待 FA 工程师复核）${r.review ? `\n- 发布前自检：${reviewText(r.review)}` : ""}

## D2 问题描述
${r.d2Problem}

## D3 临时围堵措施
${list(r.d3Containment)}

## D4 根本原因
${r.d4RootCause}

### 证据链
${r.evidence.map((e, i) => `${i + 1}. ${e}`).join("\n")}

## D5 永久纠正措施
${list(r.d5Corrective)}

## D7 预防再发
${list(r.d7Preventive)}
${reviewMarkdown(r.review)}`;
}

function reviewMarkdown(v: Report8D["review"]) {
  if (!v) return "";
  const { unresolved, notes } = splitReview(v);
  const list = (xs: ReviewIssue[]) => xs.map((x) => `- ${x.text}`).join("\n");
  return [
    unresolved.length ? `\n## 自检未通过的项（请人工核对）\n${list(unresolved)}\n` : "",
    notes.length ? `\n## 待人工核对（自检只提示，不退回）\n${list(notes)}\n` : "",
  ].join("");
}

export function download(name: string, text: string, type = "text/markdown") {
  const url = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Section({ code, title, children, dim }: { code: string; title: string; children: React.ReactNode; dim?: boolean }) {
  return (
    <section className={`grid gap-x-4 gap-y-1 border-t border-line-soft py-3.5 sm:grid-cols-[6.5rem_minmax(0,1fr)] ${dim ? "opacity-45" : ""}`}>
      <h4 className="text-[13px] font-semibold text-ink">
        <span className="mr-1.5 text-muted num">{code}</span>
        {title}
      </h4>
      <div className="text-[13px] leading-relaxed text-ink-2">{children}</div>
    </section>
  );
}

function Bullets({ items, caret }: { items: string[]; caret?: boolean }) {
  return (
    <ul className="space-y-1">
      {items.map((x, i) => (
        <li key={i} className="relative pl-3.5 before:absolute before:top-[0.6em] before:left-0 before:size-1.5 before:rounded-full before:bg-line">
          <span className={caret && i === items.length - 1 ? "caret" : undefined}>{x}</span>
        </li>
      ))}
    </ul>
  );
}

export function ReportCard({ report: r }: { report: Report8D }) {
  const [copied, setCopied] = useState(false);
  const sev = SEVERITY[r.severity];
  return (
    <article className="overflow-hidden rounded-xl border border-ink/15 bg-white shadow-[0_1px_0_#d3dadf,0_8px_24px_-12px_rgba(27,36,48,0.25)]">
      <header className="border-b border-line-soft px-5 pt-4 pb-3.5">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="font-semibold text-ink num">{r.id}</span>
          <span className="rounded-full px-2 py-0.5 font-medium" style={{ background: sev.bg, color: sev.fg }}>
            {sev.label}
          </span>
          <span className="text-muted">草稿，待 FA 工程师复核</span>
          {r.review && (
            <span className={splitReview(r.review).unresolved.length ? "font-medium text-warn" : "text-muted"}>发布前自检{reviewText(r.review)}</span>
          )}
        </div>
        <h3 className="mt-2 text-lg leading-snug font-semibold text-balance text-ink">{r.title}</h3>
        <div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-2 text-xs text-ink-2">
          <span>
            涉及批次 <span className="font-medium text-ink num">{r.lotIds.join("、")}</span>
          </span>
          <span className="flex items-center gap-2">
            根因置信度
            <span className="relative inline-block h-1.5 w-20 rounded-full bg-line-soft">
              <span className="absolute inset-y-0 left-0 rounded-full bg-ink" style={{ width: `${r.confidence * 100}%` }} />
            </span>
            <span className="font-medium text-ink num">{Math.round(r.confidence * 100)}%</span>
          </span>
          <span className="ml-auto flex gap-2">
            <button
              type="button"
              onClick={async () => {
                await navigator.clipboard.writeText(reportMarkdown(r));
                setCopied(true);
                setTimeout(() => setCopied(false), 1600);
              }}
              className="rounded-md border border-line px-2.5 py-1 text-ink-2 hover:border-ink/40 hover:text-ink"
            >
              {copied ? "已复制" : "复制全文"}
            </button>
            <button type="button" onClick={() => download(`${r.id}.md`, reportMarkdown(r))} className="rounded-md bg-ink px-2.5 py-1 font-medium text-white hover:bg-ink/85">
              导出 Markdown
            </button>
          </span>
        </div>
      </header>
      <div className="px-5 pb-2">
        <Section code="D2" title="问题描述">
          {r.d2Problem}
        </Section>
        <Section code="D3" title="临时围堵">
          <Bullets items={r.d3Containment} />
        </Section>
        <Section code="D4" title="根本原因">
          <p className="text-ink">{r.d4RootCause}</p>
          <ol className="mt-2.5 space-y-1.5">
            {r.evidence.map((e, i) => (
              <li key={i} className="grid grid-cols-[1.25rem_minmax(0,1fr)] text-xs leading-relaxed">
                <span className="text-muted num">{i + 1}</span>
                <span>{e}</span>
              </li>
            ))}
          </ol>
        </Section>
        <Section code="D5" title="纠正措施">
          <Bullets items={r.d5Corrective} />
        </Section>
        <Section code="D7" title="预防再发">
          <Bullets items={r.d7Preventive} />
        </Section>
        {r.review && <ReviewNotes review={r.review} />}
      </div>
    </article>
  );
}

/** 报告末尾的自检结果：批次没改完的问题；引用、数字对不上的提示 */
function ReviewNotes({ review }: { review: NonNullable<Report8D["review"]> }) {
  const { unresolved, notes } = splitReview(review);
  return (
    <>
      {!!unresolved.length && (
        <section className="border-t border-line-soft py-3.5">
          <h4 className="mb-2 text-[13px] font-semibold text-warn">自检没改完的问题，请人工核对</h4>
          <IssueGroups issues={unresolved} />
        </section>
      )}
      {!!notes.length && (
        <section className="border-t border-line-soft py-3.5">
          <h4 className="text-[13px] font-semibold text-ink">待人工核对</h4>
          <p className="mt-0.5 mb-2 text-xs leading-relaxed text-muted">
            自检没能确认这些地方：引用的章节没对上，或数字在工具返回里没找到原值（可能是推算、四舍五入或换了写法）。自检只提示、不退回，请对照证据看一眼。
          </p>
          <IssueGroups issues={notes} />
        </section>
      )}
    </>
  );
}

// ---------- 边写边出的报告草稿 ----------

/** 写到一半的 8D 报告：工具参数（snake_case）里已经出现的字段，类型不对的一律当作还没写 */
export interface ReportDraft {
  title?: string;
  severity?: Report8D["severity"];
  lotIds?: string[];
  d2Problem?: string;
  d3Containment?: string[];
  d4RootCause?: string;
  evidence?: string[];
  d5Corrective?: string[];
  d7Preventive?: string[];
  confidence?: number;
  /** 模型正在写的字段（参数里最后出现的那个键），光标就闪在这里 */
  current?: string;
  /** 报告里已经写出来的字数，给标题栏的进度提示用 */
  chars: number;
}

export function toReportDraft(input: unknown): ReportDraft {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { chars: 0 };
  const o = input as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined);
  const severity = str(o.severity);
  const d: ReportDraft = {
    title: str(o.title),
    severity: severity && severity in SEVERITY ? (severity as Report8D["severity"]) : undefined,
    lotIds: strs(o.lot_ids),
    d2Problem: str(o.d2_problem),
    d3Containment: strs(o.d3_containment),
    d4RootCause: str(o.d4_root_cause),
    evidence: strs(o.evidence),
    d5Corrective: strs(o.d5_corrective),
    d7Preventive: strs(o.d7_preventive),
    confidence: typeof o.confidence === "number" && o.confidence >= 0 && o.confidence <= 1 ? o.confidence : undefined,
    current: Object.keys(o).at(-1),
    chars: 0,
  };
  for (const v of [d.title, d.d2Problem, d.d4RootCause, ...[d.d3Containment, d.evidence, d.d5Corrective, d.d7Preventive].flat()]) {
    d.chars += v?.length ?? 0;
  }
  return d;
}

/**
 * 模型生成 publish_8d_report 参数时，把已经写出来的部分按正式报告的版式先排出来。
 * writing=true 表示参数还在流式到达（光标闪在正在写的字段上）；false 表示写完了，正在发布前自检。
 */
export function ReportDraftCard({ draft: d, writing }: { draft: ReportDraft; writing: boolean }) {
  const at = (key: string) => writing && d.current === key;
  const text = (v: string | undefined, key: string) => (v ? <span className={at(key) ? "caret" : undefined}>{v}</span> : <Pending />);
  const list = (v: string[] | undefined, key: string) => (v?.length ? <Bullets items={v} caret={at(key)} /> : <Pending />);
  const sev = d.severity && SEVERITY[d.severity];
  return (
    <article aria-busy={writing} className="overflow-hidden rounded-xl border border-dashed border-ink/25 bg-white">
      <header className="border-b border-line-soft px-5 pt-4 pb-3.5">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="font-semibold text-ink">8D 报告</span>
          {sev && (
            <span className="rounded-full px-2 py-0.5 font-medium" style={{ background: sev.bg, color: sev.fg }}>
              {sev.label}
            </span>
          )}
          <span className="text-muted">{writing ? "正在起草，内容还会变" : "写完了，正在发布前自检"}</span>
        </div>
        <h3 className="mt-2 text-lg leading-snug font-semibold text-balance text-ink">
          {d.title ? <span className={at("title") ? "caret" : undefined}>{d.title}</span> : <span className="text-muted/70">标题还没写</span>}
        </h3>
        {(d.lotIds?.length || d.confidence != null) && (
          <div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-2 text-xs text-ink-2">
            {!!d.lotIds?.length && (
              <span>
                涉及批次 <span className="font-medium text-ink num">{d.lotIds.join("、")}</span>
              </span>
            )}
            {d.confidence != null && (
              <span className="flex items-center gap-2">
                根因置信度
                <span className="relative inline-block h-1.5 w-20 rounded-full bg-line-soft">
                  <span className="absolute inset-y-0 left-0 rounded-full bg-ink" style={{ width: `${d.confidence * 100}%` }} />
                </span>
                <span className="font-medium text-ink num">{Math.round(d.confidence * 100)}%</span>
              </span>
            )}
          </div>
        )}
      </header>
      <div className="px-5 pb-2">
        <Section code="D2" title="问题描述" dim={d.d2Problem == null}>
          {text(d.d2Problem, "d2_problem")}
        </Section>
        <Section code="D3" title="临时围堵" dim={d.d3Containment == null}>
          {list(d.d3Containment, "d3_containment")}
        </Section>
        <Section code="D4" title="根本原因" dim={d.d4RootCause == null}>
          <p className="text-ink">{text(d.d4RootCause, "d4_root_cause")}</p>
          {!!d.evidence?.length && (
            <ol className="mt-2.5 space-y-1.5">
              {d.evidence.map((e, i, all) => (
                <li key={i} className="grid grid-cols-[1.25rem_minmax(0,1fr)] text-xs leading-relaxed">
                  <span className="text-muted num">{i + 1}</span>
                  <span className={at("evidence") && i === all.length - 1 ? "caret" : undefined}>{e}</span>
                </li>
              ))}
            </ol>
          )}
        </Section>
        <Section code="D5" title="纠正措施" dim={d.d5Corrective == null}>
          {list(d.d5Corrective, "d5_corrective")}
        </Section>
        <Section code="D7" title="预防再发" dim={d.d7Preventive == null}>
          {list(d.d7Preventive, "d7_preventive")}
        </Section>
      </div>
    </article>
  );
}

function Pending() {
  return <span className="text-muted">待写</span>;
}
