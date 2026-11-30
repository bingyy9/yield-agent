// 分词：中文切成相邻两字（bigram），英文/数字按整词。不依赖任何分词库，服务端检索和前端高亮共用。
// 例："聚焦环 edge CD" → ["聚焦", "焦环", "edge", "cd"]

const CJK = /[㐀-鿿]/;
// 一段连续的中文，或一个英文数字词（允许 ETCH-07、0.93、r=0.93 这类中间带 - . = 的写法）
const RUN = /[㐀-鿿]+|[a-z0-9]+(?:[-.=][a-z0-9]+)*/g;

export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const [run] of text.toLowerCase().matchAll(RUN)) {
    if (!CJK.test(run[0])) {
      out.push(run);
    } else if (run.length === 1) {
      out.push(run);
    } else {
      for (let i = 0; i < run.length - 1; i++) out.push(run.slice(i, i + 2));
    }
  }
  return out;
}

// 给前端高亮用：标出 text 里哪些字符命中了查询词
export function highlightMask(text: string, query: string): boolean[] {
  const mask = new Array<boolean>(text.length).fill(false);
  const lower = text.toLowerCase();
  for (const term of new Set(tokenize(query))) {
    if (term.length < 2) continue; // 单个字高亮出来太碎
    let i = lower.indexOf(term);
    while (i !== -1) {
      for (let k = i; k < i + term.length; k++) mask[k] = true;
      i = lower.indexOf(term, i + 1);
    }
  }
  return mask;
}
