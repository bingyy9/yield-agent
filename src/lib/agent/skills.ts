// 技能（Skill）：按任务类型写好的操作手册，放在 skills/<名字>/SKILL.md。
// 渐进式披露：系统提示词里只放每个技能的一句「什么时候用」（skillIndex），
// 模型判断需要时调用 load_skill 工具，才把整份手册读进对话。没用到的技能不占上下文。
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

export const SKILLS_DIR = path.join(process.cwd(), "skills");

export interface Skill {
  /** 目录名，也是 load_skill 的参数 */
  name: string;
  /** 中文名，界面和提示词里显示 */
  title: string;
  /** 什么时候用：会原样放进系统提示词，模型靠它决定要不要加载 */
  description: string;
  /** 正文：加载后才交给模型 */
  body: string;
}

export function parseSkill(dir: string, raw: string): Skill {
  const m = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!m) throw new Error(`skills/${dir}/SKILL.md: 缺少 --- 包围的文件头`);
  const meta: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  for (const key of ["name", "title", "description"]) {
    if (!meta[key]) throw new Error(`skills/${dir}/SKILL.md: 文件头缺少 ${key}`);
  }
  if (meta.name !== dir) throw new Error(`skills/${dir}/SKILL.md: name 应该和目录名一致（${dir}），现在是 ${meta.name}`);
  const body = m[2].trim();
  if (!body) throw new Error(`skills/${dir}/SKILL.md: 正文是空的`);
  return { name: meta.name, title: meta.title, description: meta.description, body };
}

let cache: Skill[] | null = null;

/** 读取全部技能（只读一次）。目录或文件格式不对直接报错，免得模型拿到半截手册 */
export function listSkills(): Skill[] {
  if (!cache) {
    cache = readdirSync(SKILLS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
      .map((dir) => parseSkill(dir, readFileSync(path.join(SKILLS_DIR, dir, "SKILL.md"), "utf8")));
    if (!cache.length) throw new Error("skills/ 目录下没有技能");
  }
  return cache;
}

export const getSkill = (name: string) => listSkills().find((s) => s.name === name);

/** 系统提示词里的技能目录：每个技能一行，只有名字和「什么时候用」 */
export const skillIndex = () => listSkills().map((s) => `- ${s.name}（${s.title}）：${s.description}`).join("\n");
