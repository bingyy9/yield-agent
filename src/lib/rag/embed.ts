// 本地向量模型：bge-small-zh-v1.5（BAAI 出的中文小模型，512 维，量化后约 24 MB）。
// 用 transformers.js 在 Node 进程里直接跑 ONNX，不调任何云端接口，不需要 Key，也不花钱。
// 第一次用时从 hf-mirror.com 下载模型到 .cache/models，之后都从本地读。
import path from "node:path";
import type { FeatureExtractionPipeline } from "@huggingface/transformers";

export const EMBED_MODEL = "Xenova/bge-small-zh-v1.5";
// bge 的约定：查询前加这句指令，文档不加。查询短、文档长，加指令能让两者在向量空间里更好对齐
const QUERY_INSTRUCTION = "为这个句子生成表示以用于检索相关文章：";

let loading: Promise<FeatureExtractionPipeline> | null = null;

function getExtractor() {
  loading ??= (async () => {
    const { pipeline, env } = await import("@huggingface/transformers");
    // 国内连不上 huggingface.co，走镜像；想换源就设 HF_ENDPOINT
    env.remoteHost = process.env.HF_ENDPOINT ?? "https://hf-mirror.com/";
    env.cacheDir = path.join(process.cwd(), ".cache", "models");
    return pipeline("feature-extraction", EMBED_MODEL, { dtype: "q8" });
  })().catch((err) => {
    loading = null; // 下次再试，比如网络恢复后
    throw err;
  });
  return loading;
}

async function embed(texts: string[]): Promise<number[][]> {
  const extractor = await getExtractor();
  // bge 取 [CLS] 位置的输出当句向量，再归一化成长度 1：之后两个向量的点积就是余弦相似度
  const out = await extractor(texts, { pooling: "cls", normalize: true });
  return out.tolist() as number[][];
}

export function embedDocuments(texts: string[]) {
  return embed(texts);
}

export async function embedQuery(query: string) {
  return (await embed([QUERY_INSTRUCTION + query]))[0];
}
