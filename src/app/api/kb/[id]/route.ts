// 按编号取知识库里的整篇文档，给前端「查看全文」用。只读本地索引，不调用任何模型。
import { getDocument } from "@/lib/rag/search";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const doc = getDocument(decodeURIComponent(id));
  if (!doc) return Response.json({ error: `知识库里没有 ${id}` }, { status: 404 });
  return Response.json(doc);
}
