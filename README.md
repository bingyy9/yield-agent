# FAgent：DRAM 良率与失效分析 Agent（Demo）

> 第一次接触？先读 **[docs/学习指南.md](docs/学习指南.md)**：从芯片制造基础、Agent 原理讲到代码走读和动手练习。要部署到国内服务器，看 **[docs/部署指南.md](docs/部署指南.md)**。

面向存储芯片 fab 的良率 / 失效分析助手。给它一个良率异常，它会自己调用工具一步步查：
批次良率 → Bin 柏拉图 → 晶圆图空间模式 → 设备共性分析（卡方检验）→ 设备日志 → 在线量测 → 历史 FA 案例 → 影响范围 → 8D 报告草稿。

所有数据都是模拟的（D1b LPDDR5 16Gb，约 30 个批次），但工具里的统计计算是真的在跑。

Agent 用到三样本事：**工具调用**（查数据、做统计、发布报告）、**RAG**（检索工厂知识库里的历史 8D 和 SOP）、**技能**（Skill：调查步骤、影响范围、8D 写法写成三份操作手册，系统提示词里只放目录，用到时再用 `load_skill` 读进来）。

## 运行

```bash
npm install
npm run dev        # http://localhost:3000
```

### 两种模式

- **离线回放**（默认）：用确定性脚本驱动同一套工具，过程和结果都是真实计算出来的，适合在没有外网的环境演示。
- **在线 Agent**：在 `.env.local` 里配置

  ```
  ANTHROPIC_API_KEY=sk-ant-...
  # 可选，默认 claude-opus-5
  CLAUDE_MODEL=claude-opus-5
  ```

  配好后在页头把模式从「离线回放」切到「在线」，就由 Claude 自主决定调用哪些工具。

- **在线 Agent（国产模型）**：Claude API 在国内用不了，可以改接 DeepSeek、通义千问、智谱 GLM、腾讯混元等支持工具调用的模型（走 OpenAI 兼容协议，代码在 `src/lib/agent/compat.ts`）：

  ```
  LLM_PROVIDER=deepseek      # deepseek / qwen / glm / hunyuan，默认 deepseek
  LLM_API_KEY=sk-...         # 在对应厂商控制台申请
  # 以下都是可选
  LLM_MODEL=deepseek-chat    # 覆盖默认模型，名字以厂商控制台为准
  LLM_BASE_URL=https://...   # 用预设以外的厂商或代理时填，此时 LLM_MODEL 也必填
  LLM_STREAM=false           # 关闭流式；qwen 默认就是关闭的
  LLM_MAX_TOKENS=8192
  ```

  | LLM_PROVIDER | 接口地址 | 默认模型 |
  | --- | --- | --- |
  | `deepseek` | `https://api.deepseek.com` | `deepseek-chat` |
  | `qwen` | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen-plus` |
  | `glm` | `https://open.bigmodel.cn/api/paas/v4` | `glm-4.6` |
  | `hunyuan` | `https://api.hunyuan.cloud.tencent.com/v1` | `hunyuan-turbos-latest` |

- **访问口令（在线模式必配）**：在线模式花的是真钱，必须再配一个口令，没配口令时在线模式关闭：

  ```
  ACCESS_CODE=你定的口令
  LIVE_RATE_LIMIT=20         # 可选，同一个 IP 每小时最多几轮在线对话，默认 20
  ```

  配了 Key 和口令后，打开页面会先弹口令框：输对了进在线模式；也可以点「不用口令，使用离线回放」。服务端每次在线请求都会重新核对口令，并限制频率和对话记录长度（`src/lib/agent/access.ts`）。调查开始后模式就锁定了，要换先点「新调查」。

  配了两种 Key 时，「在线」用 Claude（`ANTHROPIC_API_KEY` 优先）。改完 `.env.local` 重启服务即可，不用重新构建。

### 每次调查花了多少钱

每轮调查结束时，日志最后一行显示「本次用了 X 个 token，约 ¥Y」，点开看明细（模型、调了几次、输入 / 缓存命中 / 缓存写入 / 输出）。在线模式同时往服务器日志写一行 `[usage] {...}`，`npm run cost` 按天汇总。金额按 `src/lib/agent/pricing.ts` 里的参考单价估算，以平台账单为准；对不上时在 `.env.local` 里覆盖（元 / 百万 token）：

```
PRICE_INPUT=2              # 输入单价，和 PRICE_OUTPUT 都配了才生效
PRICE_OUTPUT=3             # 输出单价
PRICE_CACHE_HIT=0.2        # 可选，命中缓存的输入单价，不配按输入全价算
PRICE_CACHE_WRITE=2        # 可选，缓存写入单价（Claude）
USD_CNY=7.1                # 可选，美元汇率，只影响 Claude
```

### 导出对话日志

服务端不保存对话。调查开始后，页头会出现「导出日志」按钮，点一下就把整场对话下载成 `fagent-log-*.json`：每轮的问题、每个工具的入参 / 结果 / 耗时、报错，以及在线模式下模型看到的完整对话记录。排查问题时把这个文件发出去就行，字段说明见学习指南 4.10 节。

## 演示脚本（三个预置场景）

| 场景 | 现象 | Agent 查到的根因 |
| --- | --- | --- |
| N3B417 | 数据保持失效（Bin 7）呈边缘环 | ETCH-07 腔体 C 换聚焦环后边缘刻蚀不足，p = 6.6×10⁻²⁴；5 个在制批次共 46 片需要拦截 |
| N3B409 | 阵列不可修复（Bin 6），少数晶圆有弧线 | CMP-03 研磨头 H2 划伤 |
| N3B412 | IDD 漏电（Bin 4）在晶圆中心成团 | DEP-11 腔体 B 喷淋头中心堵塞，TiN 顶电极偏薄 |

## 目录

- `src/lib/fab/`：模拟 fab，包括晶圆与 Bin 生成、设备与事件、量测、统计分析
- `data/kb/`：知识库源文档（20 篇 Markdown：8D 案例、SOP、设备手册、失效机理）；`data/kb-index.json` 是构建好的检索索引
- `src/lib/rag/`：知识库检索，BM25 关键词 + 本地向量模型 `bge-small-zh-v1.5` 混合检索，用 RRF 融合（不需要向量数据库，也不需要 API Key）。排完序再看关键词覆盖率和语义相似度够不够，都不够就如实返回「知识库里没有可靠的先例」，不拿不相关的文档凑数（学习指南 5.14 节）
- `src/lib/agent/`：工具定义（zod 校验）、在线循环（`live.ts` 接 Claude，`compat.ts` 接国产模型）、离线回放
- `skills/<名字>/SKILL.md`：技能（按需加载的操作手册）。文件头写 `name` / `title` / `description`，`description` 进系统提示词的技能目录，正文等模型调用 `load_skill` 才交给它（渐进式披露）；同一次对话重复加载只回「已经加载过」。两种在线后端和离线回放共用，加一份技能不用改代码（`src/lib/agent/skills.ts`，见学习指南第 6 章）
- `src/app/api/agent/route.ts`：以 NDJSON 流式输出 Agent 事件
- `src/components/`：工作台界面、晶圆图、图表
- `scripts/try-tool.ts`：在命令行直接调用某个工具，看它返回给模型的数据，例如 `npx tsx scripts/try-tool.ts get_lot_summary '{"lot_id":"N3B417"}'`
- 知识库命令：`npm run kb:build` 改完文档后重建索引；`npm run kb:check` 检查索引是否最新并预下载向量模型；`npm run kb:eval` 对比关键词、向量、混合三种检索的命中率，并用 40 道有答案 / 没答案的题标定拒答门槛
- 日志评分：在页面上点「导出日志」，然后 `npm run eval:log <日志文件> [更多日志…]`，从根因、影响范围、数字溯源、知识库引用、调查效率五项打分（满分 100），多份日志会出对比表，可以用来比较不同模型。只读日志，不调模型，不花钱（规则见学习指南 4.11 节）
- 花费统计：`npm run cost [日志文件]` 读服务器日志里的 `[usage]` 行，按天汇总次数、token 和金额，列出最贵的 5 次；`npm run eval:log` 的成绩单也多了一行「花费」（见学习指南 4.13 节）
- 发布前自检：`publish_8d_report` 发布前先核对批次（和 `find_exposed_lots` 一致，含批数、片数、片号、过站日期）、知识库引用（章节存在且检索过）、数字（工具返回过）。只有批次有问题才退回给模型改，最多退回 2 次，同一条问题改了还原样出现就不再退第二次，没改完的附在报告上请人工核对；引用、数字对不上只在报告末尾标「待人工核对」，不退回，免得解析写法、四舍五入之类的误报逼模型改对的地方（`src/lib/agent/review.ts`，见学习指南 4.12 节）
- 离线回归测试：`npm run test:review` 用 100 多条用例检查发布前自检（各种正确写法不误报、各种错误必须抓到、多轮追问、退回次数）、技能加载和离线回放的各种问法分流，几秒跑完，不调模型、不花钱；改了 `review.ts` / `numbers.ts` / `replay.ts` 后先跑一遍（见学习指南 4.15 节）
- 边写边出的报告：模型生成 `publish_8d_report` 的参数时，参数片段一到就用宽容的 JSON 解析器（`src/lib/partial-json.ts`）解析，把写到一半的 8D 报告按正式版式先画出来，不用干等十几秒（见学习指南 4.14 节）
- `docs/学习指南.md`：零基础学习指南（RAG 的技术选型与理由见第 5 章，技能见第 6 章）
- `docs/部署指南.md`：部署到国内云服务器（Nginx + pm2，离线回放或国产模型在线模式）
