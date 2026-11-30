// 解析「写到一半」的 JSON。
//
// 模型调用工具时，参数是一小段一小段流过来的，比如先到 `{"title":"批次 W`，
// 再到 `0417 边缘`……标准的 JSON.parse 遇到这种半截字符串会直接抛错。
// 这里写了一个「宽容」的递归下降解析器：读到结尾就停，能解析多少算多少。
//
//   {"title":"批次 W04          →  { title: "批次 W04" }          半截字符串保留
//   {"title":"A","sev           →  { title: "A" }                 半截的键丢掉
//   {"lot_ids":["W1","W2        →  { lot_ids: ["W1", "W2"] }      数组照样往里放
//   {"confidence":0.8           →  { confidence: 0.8 }            已读到的数字保留
//   {"ok":tr                    →  {}                             半截的 true/false/null 丢掉
//
// 永远不抛错：真遇到不合法的字符，就把已经解析出来的部分返回。
// 另外，JS 对象的键会按插入顺序排列，所以「最后一个键」就是模型正在写的字段。

const MISSING = Symbol("missing");
type Value = unknown | typeof MISSING;

export function parsePartialJson(src: string): unknown {
  let i = 0;

  const ws = () => {
    while (i < src.length && /\s/.test(src[i])) i++;
  };

  function value(): Value {
    ws();
    if (i >= src.length) return MISSING;
    const c = src[i];
    if (c === "{") return object();
    if (c === "[") return array();
    if (c === '"') return string().value;
    if (c === "-" || (c >= "0" && c <= "9")) return number();
    return literal();
  }

  function object(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    i++; // {
    while (true) {
      ws();
      if (i >= src.length) return out;
      if (src[i] === "}") {
        i++;
        return out;
      }
      if (src[i] === ",") {
        i++;
        continue;
      }
      if (src[i] !== '"') return out; // 不合法，到此为止
      const key = string();
      if (!key.done) return out; // 键名都没写完，丢掉
      ws();
      if (src[i] !== ":") return out;
      i++;
      const v = value();
      if (v === MISSING) return out;
      out[key.value] = v;
    }
  }

  function array(): unknown[] {
    const out: unknown[] = [];
    i++; // [
    while (true) {
      ws();
      if (i >= src.length) return out;
      if (src[i] === "]") {
        i++;
        return out;
      }
      if (src[i] === ",") {
        i++;
        continue;
      }
      const v = value();
      if (v === MISSING) return out;
      out.push(v);
    }
  }

  function string(): { value: string; done: boolean } {
    i++; // "
    let s = "";
    while (i < src.length) {
      const c = src[i];
      if (c === '"') {
        i++;
        return { value: s, done: true };
      }
      if (c === "\\") {
        const e = src[i + 1];
        if (e === undefined) break; // 反斜杠刚好卡在结尾
        if (e === "u") {
          const hex = src.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) break; // \u 后面还没写满 4 位
          s += String.fromCharCode(parseInt(hex, 16));
          i += 6;
          continue;
        }
        const map: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f" };
        s += map[e] ?? e; // \" \\ \/ 原样
        i += 2;
        continue;
      }
      s += c;
      i++;
    }
    i = src.length;
    return { value: s, done: false };
  }

  function number(): Value {
    const m = /^-?\d*\.?\d*(?:[eE][+-]?\d*)?/.exec(src.slice(i));
    const text = m ? m[0] : "";
    i += Math.max(text.length, 1);
    const n = parseFloat(text);
    return Number.isFinite(n) ? n : MISSING;
  }

  function literal(): Value {
    for (const [word, v] of [["true", true], ["false", false], ["null", null]] as const) {
      if (src.startsWith(word, i)) {
        i += word.length;
        return v;
      }
    }
    i = src.length; // 半截的 tr / fal 之类，或者不认识的字符
    return MISSING;
  }

  try {
    const v = value();
    return v === MISSING ? undefined : v;
  } catch {
    return undefined;
  }
}
