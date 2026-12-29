# Shotgraph

**BYO-model、框架无关的 AI 视频生产编排 Harness —— 基于 LangGraph 的 TypeScript 库。**

[![npm version](https://img.shields.io/npm/v/shotgraph.svg)](https://www.npmjs.com/package/shotgraph)
[![CI](https://github.com/YIbaikaishui/shotgraph/actions/workflows/ci.yml/badge.svg)](https://github.com/YIbaikaishui/shotgraph/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![node >= 20](https://img.shields.io/badge/node-%3E%3D20-339933.svg)](https://nodejs.org)
[![zero vendor SDKs](https://img.shields.io/badge/vendor%20SDKs-zero-4f46e5.svg)](#端口--自带模型)

[English](./README.md) | 简体中文

---

## Shotgraph 是什么？

Shotgraph 把一个故事想法（或一段参考视频）变成一张**经过校验、可直接执行的节点图**，再用确定性的 QA 验证器与有界返工循环**把住成片质量关**。

它是一个**库**，不是应用也不是 SaaS。你把它嵌进自己的后端或 Worker，通过四个小端口接入自己的 LLM、选模路由、渲染器（ffmpeg、云转码、TTS……）和数据库。Shotgraph 负责那些从零重写很痛苦、又最容易埋雷的编排部分：

- **规划** —— 三条 LangGraph 状态机：原创故事、参考视频改编、参考视频启发的新故事；另有一条固定模板路径用于"保留原片运镜节奏、改写主体内容"。
- **物化（Materialization）** —— 确定性地把 beats + shots + characters 转成 `image` / `video` / `audio` / `compose` 节点与边，包括角色三视图角色卡，以及**与 `image_urls` 严格同序的 `@图片N角色名` 提示词 token**。
- **失败卫生** —— 工作流持久化后若启动失败，自动删除刚创建的草稿，不留僵尸记录。
- **质量门禁** —— `verifyStoryboardWorkflow()` 把过去只写在提示词里的五条 QA 硬指标变成确定性代码；`runQaReworkLoop()` 在硬上限 `maxRounds` 内驱动"验证 → 返工"迭代。
- **重跑规划** —— `planWorkflowRerun()` 把调用方提供的尝试记录与当前图对比（输入指纹、上游产物 URL、compose 顺序、QA 错误），在付费生成之前告诉宿主哪些节点可复用、哪些必须重跑。离线回放：`npx tsx examples/replay-shot.ts tmp/demo`。

运行时依赖只有 `@langchain/core`、`@langchain/langgraph`、`@langchain/langgraph-checkpoint` 和 `zod`。没有厂商 SDK、没有数据库驱动、没有 ffmpeg 绑定，库内部也不发起任何网络请求。

> **可选搭配：** `omniweave` 是面向 TypeScript 的供应商无关**媒体生成编排 SDK**（统一图片 / 视频 / 语音供应商，提供声明式降级链、异步提交 → 轮询 → 取消、预算护栏与用量归因）。它位于**下游执行器**中，既不在 Shotgraph 内部，也不实现 `MediaPort`：Shotgraph 决定做什么、物化节点图并判定是否达标；你的执行器可以选择用 omniweave 执行物化出的 `image` / `video` / `audio` 生成节点。两者**零硬依赖** —— 详见[可选：用 omniweave 执行生成节点](#可选用-omniweave-执行生成节点)。

---

## 架构

```mermaid
flowchart TB
  Host["宿主应用 / API / UI / CLI"] --> Runner

  subgraph SG["shotgraph · TypeScript 库"]
    Runner["createShotgraphRunner(ports)"]
    Plan["plan graph 规划状态机"]
    Create["create graph 创建状态机"]
    Fixed["reference-fixed graph 固定模板状态机"]
    Mat["materializeAiShortStoryboard 物化"]
    QA["verifyStoryboardWorkflow 五条硬指标"]
    Loop["runQaReworkLoop 有界返工循环"]

    Runner --> Plan
    Runner --> Create
    Runner --> Fixed
    Create --> Mat
    Fixed --> Mat
    Mat --> QA
    QA --> Loop
  end

  subgraph PORTS["Ports 边界 · 只有接口"]
    Llm["LlmPort"]
    Sel["ModelSelectionPort"]
    Media["MediaPort"]
    Store["WorkflowStorePort"]
  end

  Plan --> Llm
  Plan --> Sel
  Plan --> Media
  Create --> Llm
  Create --> Sel
  Create --> Media
  Create --> Store
  Fixed --> Llm
  Fixed --> Sel
  Fixed --> Media
  Fixed --> Store

  Llm --> YourLLM["你的 LLM / 模型路由"]
  Sel --> YourCatalog["你的模型目录与计价"]
  Media --> YourMedia["FFmpeg / ffprobe 或媒体适配器 · 探测 · 裁剪 · 抽帧"]
  Store --> YourDB["你的数据库 / 对象存储"]

  Runner -.->|"物化后的 payload.nodes"| Exec["你的执行器 · 遍历 image / video / audio 节点"]
  Exec -->|"可选：执行生成节点"| Omni["omniweave SDK · 供应商降级链 · 任务轮询"]
  Exec -->|"compose 节点（如 ffmpeg）"| Final["最终成片"]
  Exec -.->|"runtime 证据：状态 + 产物 URL"| QA
```

三条状态机、一个物化器、一个确定性 QA 循环：

| 状态机 | 节点顺序 | 职责 |
| --- | --- | --- |
| **plan**（`buildPlanGraph`） | `resolvePlanningMode` → `planOriginalStory` \| `planReferenceVideo` \| `planVideoInspired` → `selectStoryboardModels` → `finalizePlan` | 把输入变成分段方案，并附上选模结果。 |
| **create**（`buildCreateGraph`） | `validatePlan` → `prepareShotPlan` → `selectStoryboardModels` → `buildDraft` → `materializeWorkflow` → `createWorkflow` → `startWorkflow` →（启动失败时）`cleanupDraft` | 持久化物化后的节点图并启动；绝不留僵尸草稿。 |
| **reference-fixed**（`buildReferenceFixedGraph`） | `validateModel` → `probeSourceVideo` → `resolveWindowAndSegments` → `buildSegmentPrompts` → `clipSegments` → `buildDraft` → `materializeWorkflow` → `createWorkflow` → `startWorkflow` →（`cleanupDraft`） | 固定模板参考改编，确定性的 2–5 秒分段。 |

---

## 30 秒快速开始

```bash
npm install shotgraph
```

下面这段代码就是 [`examples/quickstart.ts`](./examples/quickstart.ts)：可以离线直接运行（`npx tsx examples/quickstart.ts`），并接受 `npm run typecheck` 编译检查。生产环境把 `createMockPorts()` 换成你自己的四个端口实现即可。

```ts
import {
  createShotgraphRunner,
  runQaReworkLoop,
  verifyStoryboardWorkflow,
  type QaNodeRuntime,
  type WorkflowCreatePayload,
  type WorkflowNode,
} from 'shotgraph'
import { createMockPorts } from 'shotgraph/testing'

const USER_ID = 'user-1'
const STORY = '雨夜的天台上，两个多年未见的朋友终于把误会说开。'

// 1) Wire the four ports. `createMockPorts()` is a deterministic offline set; in production pass
//    your own { llm, modelSelection, media, workflow } implementations (see docs/ports.md).
const ports = createMockPorts()
const runner = createShotgraphRunner(ports)

// 2) Plan the storyboard (LangGraph plan machine → plan + model selection).
const plan = await runner.plan({
  userId: USER_ID,
  story: STORY,
  targetDuration: 60,
  aspectRatio: '9:16',
})

// 3) Materialize it into a node graph, persist it and start it (LangGraph create machine).
const started = await runner.createAndStart({
  userId: USER_ID,
  title: plan.title,
  story: STORY,
  summary: plan.summary,
  scene: plan.scene,
  tone: plan.tone,
  targetDuration: plan.targetDuration,
  shotDuration: plan.shotDuration,
  aspectRatio: '9:16',
  selectedModel: plan.selectedModel.value,
  beats: plan.beats,
  shotPlan: plan.shotPlan,
  characters: plan.characters,
  referenceCast: plan.referenceCast,
})
const stored = await ports.workflow.get(started.id)
if (!stored) throw new Error('workflow was not persisted')

// 4) Execute the node graph with your renderer, then write results back as runtime evidence.
//    Here every executable node simply reports a placeholder artifact.
async function renderPlaceholderGraph(payload: WorkflowCreatePayload): Promise<Record<string, QaNodeRuntime>> {
  const runtime: Record<string, QaNodeRuntime> = {}
  for (const node of payload.nodes) {
    if (node.type === 'text') continue
    runtime[node.id] = {
      status: 'succeeded',
      outputUrl: node.type === 'compose'
        ? `mock://exports/${node.id}.mp4`
        : `mock://artifacts/${node.id}.bin`,
    }
  }
  return runtime
}

const runtime = await renderPlaceholderGraph(stored.payload)

// 5) Run the deterministic QA gate before you compose or publish.
const report = verifyStoryboardWorkflow({ ...stored.payload, runtime })
console.log(`QA ${report.passed ? 'passed' : 'failed'} — score ${report.score}/100`)
for (const rule of report.rules) {
  console.log(`  ${rule.passed ? '✓' : '✗'} ${rule.ruleId}${rule.skipped ? ' (skipped)' : ''}`)
}

// 6) Optional: bounded verify → rework loop. `rework` receives the failed report and returns a
//    repaired candidate; the loop stops on the first pass and never exceeds maxRounds attempts.
async function renderNode(node: WorkflowNode): Promise<QaNodeRuntime> {
  return {
    status: 'succeeded',
    outputUrl: node.type === 'compose'
      ? `mock://exports/${node.id}.mp4`
      : `mock://artifacts/${node.id}.bin`,
  }
}

const repaired = await runQaReworkLoop({
  initial: { payload: stored.payload, runtime },
  maxRounds: 2,
  verify: (candidate) => verifyStoryboardWorkflow({ ...candidate.payload, runtime: candidate.runtime }),
  rework: async (candidate, failedReport) => {
    const next: Record<string, QaNodeRuntime> = { ...candidate.runtime }
    for (const issue of failedReport.issues) {
      const node = candidate.payload.nodes.find((item) => item.id === issue.nodeId)
      if (node) next[node.id] = await renderNode(node)
    }
    return { ...candidate, runtime: next }
  },
})
console.log(`rework loop: passed=${repaired.passed}, attempts=${repaired.reworkAttempts}, rounds=${repaired.totalRounds}`)
```

更喜欢终端？在本仓库克隆里执行 `npm run demo` 会**离线跑通全部四条路径**（零 Key、零网络、零 ffmpeg），校验 QA 门禁，演示一次"失败 → 返工 → 通过"闭环，并把 `tmp/demo/*.json` 和自包含的 `tmp/demo/storyboard-preview.html` 写到磁盘。

想接自己的模型？实现下面四个端口即可 —— 见 [`docs/ports.md`](./docs/ports.md) 与[端口](#端口--自带模型)一节。

---

## 四种生产模式

| | **原创故事** | **参考视频改编** | **视频启发新故事** | **固定模板参考改编** |
| --- | --- | --- | --- | --- |
| 选择条件 | 无 `referenceVideoUrl` | `referenceVideoUrl` + `creationIntent: 'adapt_video'`（或省略） | `referenceVideoUrl` + `creationIntent: 'new_story_with_characters'` | 调用 `createReferenceFixedAndStart()` |
| 必需输入 | `story`、`targetDuration`（30 或 60） | 另加 `referenceVideoUrl`，可选 `selectedWindowStartMs/DurationMs`、`replaceIntent` | 另加 `referenceVideoUrl`，可选 `selectedImageModel` | `story`、`referenceVideoUrl`、`selectedModel`，可选窗口与 `preferredVideoResolution` |
| Runner 调用 | `plan()` → `createAndStart()` | `plan()` → `createAndStart()` | `plan()` → `createAndStart()` | `createReferenceFixedAndStart()` |
| 规划过程 | 1 次 LLM 调用（分镜方案）；调用**抛错**时使用确定性 fallback 方案 | 1 次多模态 LLM 调用（剧情解析 → 分段 + `renderPrompt` + 分析）；结果不合法抛 `PLOT_PARSE_FAILED` | `extractDenseFrames(15)` → 1 次 LLM 调用（抽角色）→ 肖像抽帧 → 1 次 LLM 调用（新故事） | 确定性分段 → 1 次 LLM 调用（分段提示词）；响应不合格时回退模板提示词 |
| MediaPort 使用 | — | `probeSourceVideo`、`clipSegments` | `probeSourceVideo`、`extractDenseFrames`、`extractFrameAtTimestamps` | `probeSourceVideo`、`clipSegments` |
| 节点图形态 | 角色卡 + 主视觉 → N 个视频节点（`image-reference`）→ `compose` | N 个视频节点（`video-edit`，`sourceVideoUrl` 为裁剪片段）→ `compose` | N ×（`image` → `video`，镜头有台词时加 `audio`）→ `compose` | N 个视频节点（`video-edit`，模板提示词）→ `compose` |
| `project.workflowMode` | `ai_short` | `ai_short`（带 `referenceVideoUrl`） | `ai_short_video_inspired` | `ai_short_reference_fixed` |
| 角色一致性 | 三视图角色卡，每镜最多 2 张卡，`@图片N角色名` token | 由原片锁定身份 + `keepRules` / `lockedIdentityPolicy` | 角色 `portraitUrls` 注入场景 `image` 节点 | 角色表为空；主体连续性来自原片片段 |
| 典型镜头 | 4 × 8 秒（30 秒）或 6 × 10 秒（60 秒） | 剧情解析器给出的 3–12 个连续分段（每段 ≥ 1 秒） | 模型自定（提示词建议 3–10 个镜头、3–8 秒） | 覆盖窗口的 2–5 秒分段（如 14 秒 → 5 + 5 + 4） |
| QA 关注点 | 规则 4 token 对齐、单镜时长 = 8/10 秒、compose 顺序 | create 阶段校验 `editInstruction` / `renderPrompt` / `sourceSummary` 必填、compose 顺序 | 音频 `script` 非空、肖像注入、compose 顺序 | 窗口/分段时长、compose 顺序 |

create 入参里的 `targetDuration` 是普通 `number`：原创故事为 30 或 60，参考驱动模式为分段时长之和（或模型给出的总时长）。固定模板模式要求显式传入模型，并经 `ModelSelectionPort.validateReferenceFixedModel` 校验。

### 规划模式分流

```
referenceVideoUrl 为空?                                  → original
否则 creationIntent === 'new_story_with_characters'?     → video_inspired
否则                                                     → reference_video
```

---

## 角色一致性与参考图预算原理

AI 视频模型容易"漂"：同一个角色三个镜头后换了张脸。Shotgraph 用**锚定身份**来对付它，而不是靠运气：

1. **每个角色一张三视图角色卡。** 对生成式节点图（`ai_short`），`materializeAiShortStoryboard` 会创建一个 `charcard-N` 图片节点，提示词要求正视图 / 侧视图 / 背视图，同一张脸、同一套服装、发型与体型比例。所有出现该角色的镜头都引用这张卡，而不是每个镜头重新抽脸。
2. **参考图硬预算：3 张。** `MAX_VIDEO_REFERENCE_IMAGES = 3`。多数多模态视频模型单次请求最多接受 3 张参考图，而首帧（`config.image_url`）在供应商侧通常就占掉一个名额。因此 Shotgraph 只给 `config.image_urls` 分配 3 个 URL，主视觉单独走 `config.image_url` 槽位。
3. **给场景留一个名额。** `MAX_SHOT_CHARACTER_REFERENCES = MAX_VIDEO_REFERENCE_IMAGES − 1 = 2`。每个镜头最多注入**两张**角色卡；剩余名额预留给项目/场景参考（例如地点或氛围图）。超出预算的角色仍会在提示词里按名字描述，但不占参考图名额。
4. **编号 token，严格同序。** 提示词从不假设"第二张图大概就是陈学长"。`rewritePromptRefs()` 把每个 `@角色名` 重写成 `@图片N角色名`，`N` 是该角色在这个节点的 `config.image_urls` 中的 1-based 位置。顺序由 `shot.characterIds` 推导，与注入角色卡的顺序同源 —— 即使 LLM 把第二个角色写在前面，token 和参考图数组也不会错位。主视觉**不**参与编号。
5. **由 QA 强制校验。** `character-references` 规则会重新解析每个 `@图片N…` token：拒绝越界索引（只有 2 张图却写 `@图片8`）、未知标签、同下标/同名冲突、指向该镜头未绑定角色的 token（串脸）、`image-reference` 节点上的顺序错位以及缺失注入；对孤立角色、超预算角色表和未重写的裸 `@名字` 给出警告。

**视频启发新故事**模式下，从参考视频抽出的角色肖像作为 `image_urls` 注入场景 `image` 节点（用于首帧生成），生成的 `{{image-shot-N.output_url}}` 再作为视频节点的 `image_url`。**参考视频改编**与**固定模板参考改编**模式下，身份来自裁剪后的原片片段、`keepRules` 与逐镜身份策略 —— 不会凭空伪造角色卡。

> `@图片N…` 只是数据约定，不绑定某家供应商：渲染器把 `image_urls` 映射到你的模型所需的参考字段即可。严格 1:1 的顺序让这个映射是安全的。

---

## 确定性 QA 门禁与有界返工循环

五条硬指标过去只写在"后期"提示词里。Shotgraph 把它们做成一个纯函数：

```ts
import { verifyStoryboardWorkflow, runQaReworkLoop } from 'shotgraph'
// 只要门禁的进程？import { verifyStoryboardWorkflow } from 'shotgraph/qa' —— 同一组绑定，不加载 LangGraph 与 zod。

const report = verifyStoryboardWorkflow({ ...storedWorkflow.payload, runtime })
// report.passed、report.score（0–100）、report.issues[]、report.rules[5]、report.stats
```

| # | `ruleId` | 检查内容（默认值） |
| --- | --- | --- |
| 1 | `video-outputs` | 每个 `video` 节点都有运行时证据，且产物 URL 非空可访问（`outputUrl` 或 `outputs.output_url` / `video_url` / `url`）；未解析的 `{{...}}` 占位符判为无效。未提供 `runtime` 时记为 skipped 警告。 |
| 2 | `execution-status` | 每个 `image` / `video` / `audio` / `compose` 节点都在 `runtime` 中且 `status: 'succeeded'`；可选 `tasks[]` 必须全部成功且指向真实节点；指向未知节点的 runtime 记录只告警。未提供 `runtime` 时记为 skipped 警告。 |
| 3 | `shot-parameters` | 项目与节点画幅在支持集合内且一致；视频时长有限且在 1–15 秒内；镜头时长与对应视频节点一致；30 秒 / 60 秒原创故事必须是 8 秒 × 4 或 10 秒 × 6；图片/视频 prompt 非空且 12–4000 字符；音频节点 TTS `script` 非空。 |
| 4 | `character-references` | `@图片N` token 不越出 `image_urls`、标签已知（已声明角色或 `项目参考`）、无下标/名称冲突、只引用该镜头绑定的角色；`image-reference` 节点上还必须按 `shot.characterIds` 顺序出现并补齐每个绑定角色。`image_url` / `image_urls` 里的 `{{nodeId.field}}` 占位符必须解析到真实节点（提供 `runtime` 时还须成功）。孤立角色、超预算角色和未重写的裸 `@名字` 为警告。 |
| 5 | `compose-graph` | 多个视频节点时必须恰好一个 `compose` 节点；`config.inputNodeIds` 与入边都与镜头顺序一致；`compose_mode` 为 `concat`；提供 `runtime` 时，每个输入与 compose 自身都必须成功且产物有效。 |

**评分：** `score = clamp(0, 100, 100 − 20 × errors − 5 × warnings)`；`passed` 为真当且仅当 error 级问题为零。静态模式（不传 `runtime`）下规则 1、2 各产生一条警告，因此结构完美的图在补上执行证据之前得 90 分。

**返工循环：** `runQaReworkLoop({ initial, verify, rework, maxRounds })` 每次先验证；一旦通过立即停止；否则最多调用 `rework(candidate, report, attempt)` 共 `maxRounds` 次（默认 2）。返回 `{ passed, final, finalReport, totalRounds, reworkAttempts, stoppedReason, history, error? }`，`stoppedReason` 为 `'passed' | 'max-rounds' | 'rework-error'`；每条 history 精确保存当轮候选与报告。`rework` 抛错会被捕获并记为 `rework-error`；`verify` 抛错直接向上传播。全部 issue code 见 [`docs/qa-verifiers.md`](./docs/qa-verifiers.md)。

```ts
const result = await runQaReworkLoop({
  initial: { payload, runtime },
  maxRounds: 2,
  verify: (candidate) => verifyStoryboardWorkflow({ ...candidate.payload, runtime: candidate.runtime }),
  rework: async (candidate, report) => repairFlaggedNodes(candidate, report, renderer),
})
```

**重跑规划器：** `planWorkflowRerun(payload, attempt, report?, { reusePolicy })`（从 `shotgraph/qa` 或包根导出）把调用方提供的尝试记录（`runId`、`workflowId`、`nodes[id].fingerprint` 与已记录产物）与当前图对比，返回 `{ valid, blockers, rerun[], reuse[], blocked[], skipped[], nodes[], counts }`。缺失的历史记录绝不会用新配置回填；工作流 id 不一致时拒绝复用；输入变化、上游产物 URL 被替换、compose 输入顺序变化都会让所有下游失效；悬空引用与依赖环会被显式 `blocked`。`reusePolicy: 'never'` 强制所有可执行节点重跑。复用只是成本决策，不保证产物可达或与新生成完全一致。完整原因码表与示例见 [`docs/qa-verifiers.md`](./docs/qa-verifiers.md#rerun-planning-planworkflowrerun-and-nodefingerprint)。

```bash
npx tsx examples/replay-shot.ts tmp/demo   # 复用 9 个 · 重跑 video-shot-5 + compose-final · valid: true
```

局部返工留在同一次尝试里：`recordNodeRetries(payload, attempt, plan.rerun, runtime)` 只按本次尝试自己的 `attemptNumber` 记录被重跑的节点，`carryForwardAttempt(attempt, applied)` 原样保留所有未动节点的已记录证据（拒绝不同的 `attemptNumber`）。demo 在修复 `video-shot-5` + `compose-final` 后重新规划得到 `valid: true`、`reuse 11`、`rerun 0`；`report.json` 以 `rework.repairedAttempt` 与 `rework.postReworkPlan` 暴露该结果。

---

## 导演工单 —— 这些镜头到底谁来验收

规划、生成、QA 全部通过，成片仍然可能是错的：第 5 镜主角摘下眼镜，第 12 镜模型又给她戴了回去，而没有任何报告发现这件事。Shotgraph 为此加了一层**导演编排（director）**：管审查工单、镜头级批准与重拍决策，但不需要给每个细节常驻一个 agent：

```ts
import { planDirectorShoot, createDirectorSession, buildDirectorRerun } from 'shotgraph'

const plan = planDirectorShoot({
  workflowId: 'wf-director-20',
  scenes: [{ id: 'S1', shotIds: ['video-shot-1', /* … */ 'video-shot-5'] }, /* S2..S4 */],
  continuity: [
    { shotId: 'video-shot-5', feature: 'glasses', state: 'off' },
    { shotId: 'video-shot-18', feature: 'glasses', state: 'on' },
  ],
})

const session = createDirectorSession(plan, { reviewers })   // 注入的专业 Agent（审查端口）
const orders = session.dispatch(['scene-S1'])                // 幂等工单
await session.review(['scene-S1'], evidenceByShot)           // 判定必须有真实产物

const outcome = buildDirectorRerun({ plan, state: session.state, payload: stored.payload, attempt })
// outcome.plan.rerun = ['video-shot-12', 'compose-final'] —— 其余镜头一律不重跑
// outcome.settled    = false，直到重拍镜头被重新审查
```

| 模块 | 决定什么 |
| --- | --- |
| `planDirectorShoot` | 场景审查、连续性**区间**（第 6..17 镜必须保持 `glasses: off`）与表演节点，任务 id 稳定可持久化 |
| `DirectorSession` | 派工 / 重放工单、记录带署名的判定、按镜头保存 `approvedRevision`、重拍或改版后只重开受影响的镜头 |
| `buildDirectorRerun` | 把**已确认**的重拍转成节点级问题并复用 `planWorkflowRerun`；缺证据永远停在 `reinspect`，既不算通过也不触发重跑 |

三条规则让这个区分真正生效：`approved` 与 `reshoot` 都必须有产出的审查证据（否则降级为 `reinspect`）；声明的观测与连续性预期冲突时，即使 Agent 说通过也强制重拍；批准属于**派工时的镜头版本**——改版只让该镜失效，相邻镜头的批准保留。中断后用 `session.serialize()` 恢复，不会重复派工。

离线验证：`npx tsx examples/director-shoot.ts` 跑完 20 镜 / 4 场景的眼镜案例（8 张工单、只确认第 12 镜重拍、只重跑该镜 + 合成、修复后零重跑）。细节见 [`docs/director-work-orders.md`](./docs/director-work-orders.md)。

---

## 离线 Demo

```bash
git clone https://github.com/YIbaikaishui/shotgraph.git && cd shotgraph
npm install
npm run build   # 同时预打包 Demo
npm run demo
```

输出示例（实际计算约 0.1–0.3 秒，端到端远低于 5 秒）：

```
Shotgraph v0.2.0 — offline demo (no API keys, no network)
  ✓ original         wf-0001  11 nodes / 21 edges  QA 100/100 passed  Shotgraph - 宿舍夜谈
  ✓ reference_video  wf-0002   5 nodes /  4 edges  QA 100/100 passed  Shotgraph - 参考视频改编 - ...
  ✓ video_inspired   wf-0003  10 nodes /  9 edges  QA 100/100 passed  Shotgraph - 夜行新章
  ✓ reference_fixed  wf-0004   4 nodes /  3 edges  QA 100/100 passed  Shotgraph - 保留原片的运镜节奏 ...
  ✓ rework loop      wf-0001  injected "video node video-shot-5 is marked failed and has no output"
      round 0: QA 40/100 (3 errors) → automatic rework attempt 1 → round 1: QA 100/100 passed
```

产物写入 `tmp/demo/`（已加入 `.gitignore`）：

| 文件 | 内容 |
| --- | --- |
| `<mode>.plan.json` | 经 `shortDramaPlanResultSchema` 校验的 `ShortDramaPlanResult`（original、reference_video、video_inspired） |
| `<mode>.workflow.json` | 经 `storedWorkflowSchema` 校验的 `StoredWorkflow` —— 完整节点图 |
| `<mode>.qa.json` | 经 `qaReportSchema` 校验的 `QaReport` |
| `original.attempt.json` | 记录失败的那次 `video-shot-5` 尝试：逐节点状态、产物 URL、`fingerprint` 与解析后的 `inputs` —— `planWorkflowRerun` / `examples/replay-shot.ts` 的证据 |
| `report.json` | 跨模式汇总、返工轮次、返工后的证据与零重跑计划（`rework.repairedAttempt`、`rework.postReworkPlan`）与文件清单 |
| `storyboard-preview.html` | 自包含预览：带内联 SVG 占位帧的分镜卡片、节点拓扑 SVG 与边列表、角色 / `@图片N` token、QA 报告、返工时间线。无脚本、无外部请求。 |

返工演示会故意把原创工作流 runtime 里的 `video-shot-5` 弄坏：第 0 轮报出 `video-output-missing`、`runtime-status-failed` 和 `compose-input-not-ready`（40 分）；返工回调只重生成被点名的节点并重新合成；第 1 轮以 100 分通过。

---

## 端口 —— 自带模型

`createShotgraphRunner(ports)` 只需要四个接口（类型均从包根导出）：

| 端口 | 方法 | 典型实现 |
| --- | --- | --- |
| `LlmPort` | `invokeStoryboardPlan(messages)` · 可选 `invokePlotParse(messages)`（缺省回退到 `invokeStoryboardPlan`） | 你的对话 / 多模态模型。消息是普通 `{ role: 'system' \| 'user', content }`，内容分片支持 `text`、`image_url`、`video_url`。 |
| `ModelSelectionPort` | `planStoryboardVideo(input)` · `validateReferenceFixedModel(input)` | 你的模型目录、计价与路由规则。 |
| `MediaPort` | `probeSourceVideo` · `clipSegments` · `extractDenseFrames` · `extractFrameAtTimestamps` · 可选 `portraitExtractionConcurrency` | FFmpeg / ffprobe、转码服务或媒体适配器（源视频探测、裁剪、抽帧）。不是 omniweave —— 见下文。 |
| `WorkflowStorePort` | `create` · `start` · `delete` · `get` · `list` | 你的数据库 / 对象存储。状态机只调用 `create`、`start`、`delete`。 |

`shotgraph/testing` 自带零依赖默认实现，供测试、演示与原型使用：

- `defaultModelSelector` / `createDefaultModelSelector()` —— 确定性、考虑成本的选模（`mock-video-standard`、`mock-video-pro`）。
- `MockMediaPort` —— 确定性 probe（支持 `mock://` URL 提示参数）、裁剪片段 URL 与轻量内联 SVG 占位帧。
- `InMemoryWorkflowStore` —— 完整 `create/start/delete/get/list`，含归属校验与可注入时钟。
- `JsonFileExporter` —— 安全的 JSON 产物写入器（`exportJson`、`exportWorkflow`、`exportWorkflows`）。
- `MockLlmPort` —— 对每种规划调用返回确定性、过 schema 的 JSON，带 `respond` 钩子用于覆盖或注入失败。
- `createMockPorts()` —— 以上全部装配好的离线端口集合。

完整契约、错误语义与执行说明（含 omniweave 搭配）见 [`docs/ports.md`](./docs/ports.md)。

### 提示词语言与品牌白标

所有提示词模板同时提供中文（参考质量基线，默认）与英文，并可配置品牌名（默认 `Shotgraph`）：

```ts
const plan = await runner.plan({
  userId: 'u1',
  story: 'A reunion on a rainy rooftop',
  targetDuration: 60,
  promptOptions: { locale: 'en', brandName: 'Acme Studio', titlePrefix: 'Acme - ' },
})
```

规划与创建入参（以及 `PrepareReferenceFixedInput`）都接受 `promptOptions`；导出的构建器（`buildBuiltinAgentRoles`、`buildSupervisorRole`、`buildSubAgentRoles`、`buildSystemPrompt`、`buildUserPrompt`、`buildRenderPrompt`、`buildPlotParserMessages`、`buildCharacterExtractionMessages`、`buildNewStoryMessages`、`buildReferenceFixedSegmentPrompts`）直接接受 `PromptOptions`。`BUILTIN_SUPERVISOR_ROLE` / `BUILTIN_SUB_AGENT_ROLES` 是 `createMultiAgentOrchestrator` 的默认中文角色阵容。

---

## 可选：用 omniweave 执行生成节点

[`omniweave`](https://github.com/YIbaikaishui/omniweave) 是面向 TypeScript 的供应商无关**媒体生成编排 SDK**：它把图片、视频与语音供应商 —— 若干内置适配器加上你自己用 `defineProvider` 注册的插件 —— 收敛到同一套任务契约之下，提供声明式降级链、异步"提交 → 轮询 → 取消"执行、预算护栏与用量归因。Shotgraph 全文不点名任何厂商，适配器清单见 omniweave 自己的文档。

两个库的边界很清楚：

| 关注点 | 归属 |
| --- | --- |
| 故事规划、提示词模板、节点图物化、五规则 QA 门禁与有界返工循环 | **shotgraph** |
| `MediaPort` —— 源视频的探测、裁剪与抽帧 | **FFmpeg / ffprobe 或媒体适配器**（不是 omniweave） |
| 执行物化出的 `image` / `video` / `audio` **生成**节点，并带供应商降级链 | **你的执行器**，可选择由 **omniweave** 驱动 |
| 最后的 `compose` 节点（拼接成片） | **你的渲染器**（例如 ffmpeg）；omniweave 内置适配器负责生成媒体，并未实现 `COMPOSE_VIDEO` |

`createShotgraphRunner` 交出物化后的节点图之后，你的执行器遍历 `payload.nodes`，把每个生成节点翻译成一个 omniweave 任务。下面的示例只使用 omniweave 真实的公开 API（`createClient`、`ProviderTaskType`、`client.run`、`defineProvider`），并已同时对照两个包的真实类型通过类型检查。供应商标识刻意保持中性（`./omniweave-models.json`、`OMNIWEAVE_SPEECH_PROVIDER`）；请替换为你实际注册的内置适配器或插件名。

```ts
import { createClient, ProviderTaskType, type ProviderTask } from 'omniweave'
import type { QaNodeRuntime, WorkflowNode } from 'shotgraph'

// Catalog mode: logical model ids -> ordered provider fallback chains (image / video).
// All bundled adapters are registered by default; plugins add your own.
const media = createClient({ catalog: './omniweave-models.json' })

// omniweave has no catalog route for TEXT_TO_SPEECH: speech uses direct-provider mode, so name the
// TTS provider you registered (a bundled speech adapter or your own `defineProvider` plugin).
const speechProvider = process.env.OMNIWEAVE_SPEECH_PROVIDER ?? 'speech'
const tts = createClient({ defaultProvider: speechProvider })

function resolveRef(value: string | undefined, runtime: Record<string, QaNodeRuntime>): string | undefined {
  if (!value) return undefined
  return value.replace(/\{\{\s*([A-Za-z0-9_-]+)\.(output_url|audio_url)\s*\}\}/g, (_match, nodeId: string, field: string) => {
    const entry = runtime[nodeId]
    const url = field === 'audio_url' ? entry?.outputs?.audio_url ?? entry?.outputUrl : entry?.outputUrl
    if (!url) throw new Error(`runtime["${nodeId}"] has no ${field} yet`)
    return url
  })
}

function toProviderTask(node: WorkflowNode, logicalModel: string, runtime: Record<string, QaNodeRuntime>): ProviderTask | undefined {
  const config = node.config
  const refs = (values?: string[]) => (values ?? []).map((v) => resolveRef(v, runtime)).filter((v): v is string => Boolean(v))

  if (node.type === 'image') {
    const primary = resolveRef(config.image_url, runtime)
    const imageUrls = refs(config.image_urls)
    return {
      id: `${node.id}-image`,
      type: primary || imageUrls.length > 0 ? ProviderTaskType.IMAGE_TO_IMAGE : ProviderTaskType.IMAGE_GENERATION,
      model: logicalModel,
      input: { prompt: config.prompt ?? '', size: '1024x1024', imageUrl: primary, imageUrls },
    }
  }

  if (node.type !== 'video') return undefined
  const prompt = config.prompt ?? ''
  const primary = resolveRef(config.image_url, runtime)
  const references = refs(config.image_urls)
  const sourceVideoUrl = resolveRef(config.sourceVideoUrl, runtime)
  const common = {
    prompt,
    duration: config.duration,
    aspectRatio: config.aspect_ratio,
    resolution: config.resolution,
    audioUrl: resolveRef(config.audio_url, runtime),
  }

  if (config.mode === 'video-edit' && sourceVideoUrl) {
    return {
      id: `${node.id}-video`,
      type: ProviderTaskType.VIDEO_TO_VIDEO, // omniweave routes this to the video-edit chain
      model: logicalModel,
      input: { ...common, sourceVideoUrl, imageUrl: primary, imageUrls: references },
    }
  }

  // omniweave flattens imageUrl + imageUrls into ONE ordered list (imageUrl first). Shotgraph's
  // @图片N tokens are 1-based over config.image_urls only, so numbered prompts put references first.
  const imageInput = /@图片\d+/.test(prompt)
    ? { imageUrl: references[0] ?? primary, imageUrls: references.slice(1) }
    : { imageUrl: primary ?? references[0], imageUrls: references }
  return {
    id: `${node.id}-video`,
    type: ProviderTaskType.IMAGE_TO_VIDEO,
    model: logicalModel,
    input: { ...common, ...imageInput },
  }
}

// Returns the runtime evidence QA expects for one node.
export async function executeGenerationNode(
  node: WorkflowNode,
  logicalModel: string,
  runtime: Record<string, QaNodeRuntime>,
): Promise<QaNodeRuntime> {
  try {
    if (node.type === 'audio') {
      // TEXT_TO_SPEECH is served by omniweave's speech adapter; `prompt` carries the script.
      const result = await tts.run({
        id: `${node.id}-tts`,
        type: ProviderTaskType.TEXT_TO_SPEECH,
        model: node.config.tts_model ?? node.config.model ?? 'speech-02-hd',
        input: {
          prompt: node.config.script ?? '',
          providerOptions: { [speechProvider]: { voice: node.config.voice, speed: node.config.speed, pitch: node.config.pitch, volume: node.config.volume } },
        },
      })
      const url = result.output?.audio?.url
      return result.status === 'SUCCEEDED' && url
        ? { status: 'succeeded', outputUrl: url, outputs: { audio_url: url } }
        : { status: 'failed', error: result.error?.message ?? result.status }
    }

    const task = toProviderTask(node, logicalModel, runtime)
    if (!task) return { status: 'failed', error: `Node ${node.id} (${node.type}) is not a generation task` }

    // client.run = submit -> exponential-backoff polling -> terminal state, honouring both caps.
    const result = await media.run(task, { maxAttempts: 3, budgetPoints: 60, pollIntervalMs: 3000, timeoutMs: 10 * 60_000 })
    const url = result.output?.video?.url ?? result.output?.images?.[0]?.url ?? result.output?.audio?.url
    return result.status === 'SUCCEEDED' && url
      ? { status: 'succeeded', outputUrl: url }
      : { status: result.status === 'CANCELED' ? 'cancelled' : result.status === 'TIMED_OUT' ? 'timeout' : 'failed', error: result.error?.message ?? result.status }
  } catch (error) {
    return { status: 'failed', error: error instanceof Error ? error.message : String(error) }
  }
}
```

几个让交接正确的细节：

- **先把 Shotgraph 的 `{{nodeId.output_url}}` / `{{nodeId.audio_url}}` 占位符解析成真实 URL。** 节点配置引用的是上游产物（例如 `{{charcard-1.output_url}}` 或 `{{audio-shot-3.audio_url}}`）；调用 omniweave 之前，用执行器写回 `runtime` 的产物 URL 替换它们，再传纯 URL —— omniweave 的 multipart 上传适配器只接受 `http(s)` 素材地址（`data:` 与 `mock://` 仅供本地渲染器使用），所以必须先替换成真实产物 URL。
- **让 `@图片N` 与 omniweave 的有序图片列表对齐。** omniweave 会把 `imageUrl` 与 `imageUrls` 合并成一个有序列表（`imageUrl` 在前：multipart 视频适配器依次上传为 `image_1…image_N`，chat-completions 风格适配器按该顺序产出 `reference_image` 片段）；而 Shotgraph 的 `@图片N` 只对 `config.image_urls` 从 1 编号，主视觉（`config.image_url`）不在编号内。因此示例在 `image-reference` 节点上把参考图列表放在最前（`imageUrl = references[0]`，其余放进 `imageUrls`），保证 `@图片1` 仍落在第一张参考图上；没有编号 token 的节点（视频启发的镜头）则保留主视觉/首帧在前。如果你选定的绑定支持独立的首帧槽位（见 omniweave 的 route modes），也可以把主视觉放到那里。omniweave 适配器的 `promptRefStyle` 默认是 `'at-image'`（不改写提示词），只有在 `providerOptions` 里按供应商显式开启时才会把 `@图片N` 改写为 `图N`。
- **`client.run` 与 `client.process`。** `run(task, options)` 负责提交、指数退避轮询并返回终态 `RunTaskResult`（`status`、`output`、`error`、`attempts`、`pollCount`），受 `maxAttempts` / `budgetPoints` / `timeoutMs` 约束；`process(task)` 则是一次性调用，适合不需要轮询的同步任务。
- **合成仍由你负责。** omniweave 内置适配器生成图片、视频与语音；把最后一个 `compose` 节点拼接成片（例如 ffmpeg）并将成片地址写入 `runtime['compose-final'].outputUrl`，依然是执行器的职责。

当 `image` / `video` / `audio` 节点都拿到运行时证据后，重新执行 `verifyStoryboardWorkflow({ ...stored.payload, runtime })`，或者用 `runQaReworkLoop` 只重跑报告点名的节点。两个包互不 import；不使用 omniweave、直接接入你自己的生成客户端同样是一等选项。

---

## 与同类项目的差异

| | **Shotgraph** | MoneyPrinterTurbo | Hyperframes | Toonflow | 原始模型 SDK / 手写 LangGraph |
| --- | --- | --- | --- | --- | --- |
| 形态 | 可嵌入的 TypeScript **库**（含离线 Demo） | 开箱即用的短视频**应用** | 代码优先的**合成与渲染**框架 | AI **短剧生产应用 / 工作台** | 全部自己写 |
| 核心问题 | 规划 → 节点图 → QA 验收的编排 | 主题 → 素材视频 + TTS + 字幕 | 用 HTML/CSS 编写帧/时间线并渲染 | 面向终端用户的端到端 AI 剧集创作 | 取决于你 |
| 模型策略 | **BYO-model**，四个端口，零厂商 SDK | 内置供应商与预设 | 渲染/合成引擎 | 内置生成管线 | 自定 |
| 编排 | 三条 **LangGraph** 状态机，启动失败自动清理 | 流水线脚本 | 时间线 / 渲染图 | 应用服务层 | 自定义 |
| 质量门禁 | **确定性五规则验证器 + 有界返工循环** | 基础检查 | 预览 / 渲染校验 | 应用内审阅流程 | 通常只是一段提示词 |
| 作为依赖引入 | 可以 —— ESM + CJS + `.d.ts` | 否 | 可作为渲染器 | 否 | — |
| 适合场景 | 你在做自己的视频产品，需要可靠的编排与验收 | 想要现成的素材短视频生成器 | 想要代码驱动的动效与画面合成 | 想要开箱即用的短剧工作台 | 只需要单次模型调用 |

*上述项目定位基于撰写时的公开信息，可能随时间变化；Shotgraph 不打包也不依赖它们中的任何一个。* Hyperframes 这类渲染器或 Toonflow 这类应用可以出现在 Shotgraph 的任意一侧：应用可以嵌入 Shotgraph 做编排，渲染器则通过 `MediaPort` / `WorkflowStorePort` 被你的执行器调用。

---

## 如何嵌入已有流水线

Shotgraph 提供三个入口，按需要选最小的那个即可；它们就是普通的包子路径，不需要额外配置：

| 入口 | 第三方运行时 import | 适用场景 |
| --- | --- | --- |
| [`shotgraph`](https://www.npmjs.com/package/shotgraph) | `@langchain/core`、`@langchain/langgraph`、`@langchain/langgraph-checkpoint`、`zod` | 需要规划器、三条状态机与 Runner。 |
| `shotgraph/qa` | 无 —— 构建产物除包内文件外不 import 任何东西 | 已经有物化好的 payload，只需要确定性门禁与有界返工循环：独立 QA worker、CI 步骤、发布门禁、网关。 |
| `shotgraph/testing` | 无（仅 Node 内置：`fs/promises`、`path`） | 测试与原型：确定性的 mock 端口。 |

`shotgraph/qa` 导出 `verifyStoryboardWorkflow`、`runQaReworkLoop`、`QA_RULES`、`DEFAULT_QA_OPTIONS`、`DEFAULT_QA_REWORK_MAX_ROUNDS`、`pickRuntimeOutputUrl` 与 `ShotgraphError` —— 与根入口 re-export 的是同一组绑定，改 import 路径不改变行为。

```ts
// 只要门禁：不需要 runner、LLM 或模型目录。
import { verifyStoryboardWorkflow } from 'shotgraph/qa'

const report = verifyStoryboardWorkflow(stored.payload) // 静态图检查
const withRuntime = verifyStoryboardWorkflow({ ...stored.payload, runtime }) // 执行器跑完之后
if (!report.passed) process.exitCode = 1
```

### 运行时加载与安装体积要分开看

- **安装**：`npm install shotgraph` 仍会把 `@langchain/*` 与 `zod` 作为正式依赖装下来。子路径不会缩小 `node_modules`，本文也不做这个声明。
- **运行时**：QA 入口只加载、打包自己的代码。本机实测（Node 22.22.2；把打包产物装进空项目，每个样本一个冷启动 `node` 进程，`await import(entry)`，各跑 8 次）：`shotgraph/qa` 2.4–3.9 ms（中位数 2.6），`shotgraph` 481–553 ms（中位数 507）；`require('shotgraph/qa')` 后 `require.cache` 中 0 个 `@langchain`/`zod` 模块，而 `require('shotgraph')` 会加载 456 个。构建产物：`dist/qa.js` 9,373 B（gzip）对 `dist/index.js` 61,887 B。同一测法下，从 registry 安装的已发布 `0.1.0` 根入口为 469–583 ms，因此根入口的导出与加载时间实际没有变化；这次改动没有让 Runner 变快。根入口构建产物体积比 `0.1.0` 大约 1 KB（gzip），来源是工作区里已有的 `character-reference-unresolved` QA 规则，而不是新子路径。

### 把门禁接进已有工作流

门禁是纯函数，只要 payload 在手上就能接：

1. **执行器写回节点结果之后** —— 收集 `Record<nodeId, QaNodeRuntime>`（每个节点 `{ status, outputUrl }`），调用 `verifyStoryboardWorkflow({ ...payload, runtime: evidence })`。规则 1、2 与规则 5 的运行时部分随之生效；没有 `runtime` 时它们作为 skipped 警告，静态规则照常打分。
2. **作为发布门禁** —— 把 `storedWorkflow.payload` 与导出物一起留存，在 CI 每次构建时重新验证，`report.passed === false` 就让任务失败。[`examples/qa-only.ts`](./examples/qa-only.ts) 是一个完整的小版本：`npm run demo` 之后执行 `npx tsx examples/qa-only.ts tmp/demo`；退出码 0 = 全部通过，1 = 有工作流未过门禁，2 = 找不到产物。无额外依赖。默认只对已存工作流做**静态**校验，不读取任何尝试历史，所以返工循环留下的失败历史文件不会把门禁变红。加 `--attempts`（`npx tsx examples/qa-only.ts tmp/demo --attempts`）才会用同目录的 `<mode>.attempt.json` 作为 `runtime` 评估规则 1、2 与规则 5 的运行时部分；此时记录中的失败节点会让门禁失败（退出码 1），存在却无法解析的尝试文件会报 `unreadable attempt evidence`，不会被静默跳过。
3. **围绕自己的渲染器做返工循环** —— 传入 `verify` 与 `rework(candidate, report)`，只重跑 `report.issues` 点名的节点；`runQaReworkLoop` 在首次通过时停止，且不会超过 `maxRounds`。

如果你已经在用 Runner，则什么都不用改：`shotgraph` 根入口包含同样的 QA 函数，[快速开始](#30-秒快速开始)已经直接从根入口调用 `verifyStoryboardWorkflow`。

### 不经过 Runner 时的最小宿主接入

`createShotgraphRunner` 只需要四个小接口。先实现你所用模式会真正调用的方法（例如 `MediaPort` 的抽帧只有 video-inspired 与 reference-fixed 会用到），用到其他模式时再补齐对应实现。下面是形状示意，不是仓内文件：

```ts
import { createShotgraphRunner, materializeAiShortStoryboard, type ShotgraphPorts } from 'shotgraph'

const ports: ShotgraphPorts = {
  // 你的对话接口。返回模型原始文本；JSON 的提取与校验由 Shotgraph 完成。
  llm: { invokeStoryboardPlan: async (messages) => (await postJson('/v1/chat', { messages })).text },
  // 你的目录 / 计价。original 调 planStoryboardVideo；reference-fixed 调 validateReferenceFixedModel。
  modelSelection: {
    planStoryboardVideo: async (input) => myModelRouter.plan(input),
    validateReferenceFixedModel: ({ modelId }) => { if (!myCatalog.has(modelId)) throw new Error(`unknown model ${modelId}`) },
  },
  // FFmpeg / ffprobe（或转码服务）。只有 video-inspired 与 reference-fixed 需要抽帧。
  media: {
    probeSourceVideo: async (url) => myFfprobe(url),
    clipSegments: async (url, segments) => myFfmpegClipper(url, segments),
    extractDenseFrames: async (url, count) => myFrameExtractor(url, count),
    extractFrameAtTimestamps: async (url, timestamps) => myFrameExtractor(url, timestamps),
  },
  // 任意持久化：原型用 Map，生产用你的数据库。
  workflow: {
    create: async (userId, payload) => myStore.insert(userId, payload),
    start: async (id, userId) => myQueue.enqueue(id, userId),
    delete: async (id) => myStore.remove(id),
    get: async (id) => myStore.find(id),
    list: async (filter) => myStore.query(filter),
  },
}

const runner = createShotgraphRunner(ports)
// 或者：shots / characters 已由你自己产出，直接跳过分镜规划做物化：
const materialized = materializeAiShortStoryboard({ project, beats, shots, characters })
// materialized → { beats, shots, nodes, edges }；装进你的 WorkflowCreatePayload 后即可交给 QA 与存储。
```

### 什么时候该选对照项目

下面这些是应用、编辑器或渲染器，而不是可嵌入的 TypeScript 库 —— 这是区别，不是优劣判断。想要它们本身提供的形态时，选它们：

- [**MoneyPrinterTurbo**](https://github.com/harry0703/MoneyPrinterTurbo)（Python 应用）—— 想要开箱即用的"主题 → 素材短视频"生成（含 TTS 与字幕），且部署在 Python 侧。npm 上没有同名包（`moneyprinterturbo` 未被占用）。
- [**Toonflow**](https://github.com/HBAI-Ltd/Toonflow-app)（TypeScript/Vue 应用）—— 想要面向终端用户的短剧 / 漫剧工作台，带无限画布、Agent 与资产管理。npm 上没有同名包（`toonflow` 未被占用）。
- [**Hyperframes**](https://github.com/heygen-com/hyperframes)（[npm `hyperframes`](https://www.npmjs.com/package/hyperframes)）—— 想用 HTML/CSS 编写帧与时间线并渲染成 MP4，即代码驱动的动效设计。它是渲染器 / 编辑器，可以接在 Shotgraph 下游（通过你的 `MediaPort` 与渲染器），而不是替代规划与验收层。

当问题出在生成之外的那一层时选 Shotgraph：决定有哪些镜头、物化成一致的节点图、保持角色参考图对齐，并拒绝放出过不了硬门禁的图 —— 全部发生在你自己的后端、用你自己的模型。

---

## 仓库结构

```
src/
  index.ts            公共 API（ESM/CJS + 类型）
  testing.ts          shotgraph/testing 入口（Mock 与默认实现）
  qa/index.ts         shotgraph/qa 入口（门禁 + 返工循环，运行时不含 LangGraph/zod）
  ports/              LlmPort · ModelSelectionPort · MediaPort · WorkflowStorePort + defaults.ts
  runner/             plan-graph · create-graph · reference-fixed-graph · 门面
  short-drama/        原创故事规划、提示词（中/英）、草稿构建
  reference-video/    剧情解析器、分段规划
  reference-fixed/    固定模板分段、提示词、草稿构建
  video-inspired/     抽帧、角色抽取、肖像抽取、新故事规划
  shared/             物化器、参考 token、提示词选项、zod schema、工具函数
  agent/              多 Agent 编排器（LangGraph react agents）与提示词辅助
  qa/                 verifyStoryboardWorkflow · runQaReworkLoop · planWorkflowRerun · nodeFingerprint（shotgraph/qa 入口）
  director/           planDirectorShoot · DirectorSession · buildDirectorRerun（审查工单与重拍决策）
examples/
  demo.ts             离线四路径 Demo（npm run demo）
  quickstart.ts       通过类型检查的 30 秒快速开始
  qa-only.ts          shotgraph/qa 的 CI 门禁：读取已存工作流，退出码 0/1/2；默认静态，加 --attempts 才按尝试历史判定
  replay-shot.ts      离线回放规划器：对一个已存工作流 + 尝试记录给出复用 / 重跑清单（退出码 0/1/2）
  director-shoot.ts   离线 20 镜导演 Demo：8 张工单、恢复不重复派工、眼镜连续性重拍、修复后零重跑
scripts/
  demo.mjs            快速启动器：用 esbuild 预打包一次 examples/demo.ts，再由 Node 直接运行
tests/                Vitest 测试套件（单测、状态机、QA、qa 入口、导演模块、端到端 Demo）
docs/                 ports.md · adding-a-planning-mode.md · qa-verifiers.md · director-work-orders.md
```

更多文档：[`docs/ports.md`](./docs/ports.md) · [`docs/adding-a-planning-mode.md`](./docs/adding-a-planning-mode.md) · [`docs/qa-verifiers.md`](./docs/qa-verifiers.md) · [`docs/director-work-orders.md`](./docs/director-work-orders.md) · [`CHANGELOG.md`](./CHANGELOG.md) · [`CONTRIBUTING.md`](./CONTRIBUTING.md) · [`SECURITY.md`](./SECURITY.md)

---

## 开发

需要 **Node.js ≥ 20** 与 npm。

```bash
npm install
npm run typecheck   # tsc --noEmit（strict）
npm run lint        # ESLint flat config + typescript-eslint
npm test            # Vitest
npm run build       # tsup → dist/*.js、*.cjs、*.d.ts、*.d.cts（并预打包 Demo）
npm run demo        # 离线 Demo → tmp/demo/
```

## 状态

`0.2.0` 是当前源码版本（已在本地准备；npm 上已发布的仍是 `0.1.0`）。API 面刻意保持精简：三条状态机、一个物化器、四个端口、一个 QA 验证器、一个返工循环 —— QA 部分既可从根入口获取，也可单独从 `shotgraph/qa` 获取。破坏性变更会记录在 [`CHANGELOG.md`](./CHANGELOG.md) 并遵循 semver。

## 协议

[MIT](./LICENSE) © Shotgraph contributors
