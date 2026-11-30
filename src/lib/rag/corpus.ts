// 读取 data/kb/*.md 源文档并切块。只在构建索引的脚本里用（会读文件系统）。
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import type { KbChunk, KbDocType, KbDocument } from "./types";

export const KB_DIR = path.join(process.cwd(), "data", "kb");
export const INDEX_PATH = path.join(process.cwd(), "data", "kb-index.json");

const DOC_TYPES: KbDocType[] = ["8D案例", "SOP", "设备手册", "失效机理"];
// 一个章节超过这个长度就按段落再切开，保证每块语义集中
const MAX_CHUNK = 400;

export function parseDocument(file: string, raw: string): KbDocument {
  const m = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!m) throw new Error(`${file}: 缺少 --- 包围的文件头`);
  const meta: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  for (const key of ["id", "type", "title"]) {
    if (!meta[key]) throw new Error(`${file}: 文件头缺少 ${key}`);
  }
  if (!DOC_TYPES.includes(meta.type as KbDocType)) throw new Error(`${file}: type 只能是 ${DOC_TYPES.join(" / ")}`);
  const list = (s?: string) => (s ? s.split(/[,，]/).map((x) => x.trim()).filter(Boolean) : []);

  const sections = m[2]
    .split(/^## /m)
    .slice(1)
    .map((block) => {
      const nl = block.indexOf("\n");
      return { heading: block.slice(0, nl).trim(), text: block.slice(nl + 1).trim() };
    })
    .filter((s) => s.text);
  if (!sections.length) throw new Error(`${file}: 没有「## 」章节`);

  return {
    id: meta.id,
    type: meta.type as KbDocType,
    title: meta.title,
    date: meta.date ?? "",
    module: meta.module ?? "",
    tags: list(meta.tags),
    ...(meta.pattern ? { pattern: meta.pattern } : {}),
    ...(meta.bins ? { bins: list(meta.bins).map(Number) } : {}),
    ...(meta.yieldImpact ? { yieldImpact: meta.yieldImpact } : {}),
    sections,
  };
}

export function loadCorpus() {
  const files = readdirSync(KB_DIR).filter((f) => f.endsWith(".md")).sort();
  const raws = files.map((f) => readFileSync(path.join(KB_DIR, f), "utf8"));
  const docs = files.map((f, i) => parseDocument(f, raws[i]));
  const ids = new Set<string>();
  for (const d of docs) {
    if (ids.has(d.id)) throw new Error(`文档 id 重复：${d.id}`);
    ids.add(d.id);
  }
  return { docs, raws };
}

// 按章节切块；过长的章节按段落（空行或列表项）拼到不超过 MAX_CHUNK
export function chunkDocument(doc: KbDocument): KbChunk[] {
  const chunks: KbChunk[] = [];
  for (const s of doc.sections) {
    const parts: string[] = [];
    let cur = "";
    for (const para of s.text.split(/\n+/)) {
      if (cur && cur.length + para.length > MAX_CHUNK) {
        parts.push(cur);
        cur = "";
      }
      cur = cur ? `${cur}\n${para}` : para;
    }
    if (cur) parts.push(cur);
    for (const text of parts) chunks.push({ id: `${doc.id}#${chunks.length + 1}`, docId: doc.id, section: s.heading, text });
  }
  return chunks;
}

// 喂给向量模型和 BM25 的文本：带上文档编号、标题和章节名，单看一段也知道它出自哪里、在讲什么
export function chunkText(docId: string, title: string, c: { section: string; text: string }) {
  return `${docId} ${title}｜${c.section}\n${c.text}`;
}

export function hashSources(raws: string[], model: string) {
  const h = createHash("sha256").update(`${model}\n${MAX_CHUNK}\nv2\n`); // 改了切块或拼文本的方式，就把 v2 加 1
  for (const r of raws) h.update(r);
  return h.digest("hex").slice(0, 16);
}
