# 供应商：在 DSH 里使用电脑上的 Claude 和 ChatGPT

dudu 插件把电脑上已安装的 harness（第一版是 Claude Code 和 Codex，2026-11-14 加了 Pi，2026-11-19 加了 Grok、Kimi、OpenCode、
Antigravity、CodeBuddy、Devin、Factory、Qwen、Qoder）接进 DSH。新会话的聊天框上方会多一个供应商下拉框，选其中一个后，
这个会话由对应的 harness 运行，DSH 只负责显示。下拉框只列电脑上找到并启用的。

关键点：会话是 harness 自己的真实会话。在终端里用 `claude --resume` 或 `codex resume` 就能接着聊。

## 怎么运行

```
DSH 的 loop ──一步一条助手消息──▶ harness 适配器（LLM adapter）
     │                                   │
     │ 每个工具调用 = 一次镜像工具调用      │ OAR：启动已安装的 claude / codex，
     ▼                                   ▼ 读它的协议，resume，列模型
镜像工具：只等待 harness 报告的结果      claude / codex 进程（用你的登录、设置、skills、MCP）
```

- **驱动层是 [OAR](https://github.com/botiverse/oar)**（`@botiverse/oar`，Apache-2.0）。DSH 官方的 subagent 包
  （`packages/experimental/subagent-oar`）用的也是它。启动 CLI、读协议、resume、找安装位置、列模型都由 OAR 做，
  这里不再手写。2026-11-07 按主人确认的方案，改由本地包 `@dudu/oar-adapter`
  （`packages/oar-adapter/`）统一引入，依赖精确固定的官方 `@botiverse/oar@0.159.1`（2026-12-28 升级，见下），
  用 13 份带输入/输出校验的补丁保留仍有必要的本地扩展。手动压缩和通用单任务停止使用官方实现，压缩命令变更校验的兼容修正见下，
  已移除原 `0.75.0-dudu.2` 中相应的重复补丁。仓库不再维护完整的上游副本；
  `npm install` 和打包从官方依赖生成被忽略的 `.generated/oar/`，不修改 `node_modules`。
  来源、原包 integrity、各文件校验与维护步骤记在包内 `README.md`、`upstream.json`，保留原许可证和 NOTICE。
  打包把 Claude 和 Codex 两个 runtime 的依赖打成一个文件
  （`host/providers/oar-runtimes.mjs`），Pi 的 runtime 和它的 SDK 另打成 `host/providers/oar-pi.mjs`（约 16.5 MB，第一次开 Pi 会话或列 Pi 的模型时才加载），安装后的插件没有自己的依赖；包里的许可证在
  `dist/THIRD_PARTY_NOTICES.txt`。升级时先对照上游检查本地扩展，再用真实的 Claude、Codex 做相关回归；全量测试仍需主人明确同意。
- **DSH 一侧是我们自己的**（`host/providers/`）：
  - `harness-bridge.mjs`：适配器。DSH 每请求一步，就回放 harness 的一条助手消息；harness 的工具调用变成镜像工具的调用。
    harness 的会话 id 记在助手消息的 `source.replayState` 里，DSH 重启后也能接着用。通过公开的
    `sessionQuery.observeSession` 的不可变快照（旧宿主按能力选择 `readSession` / `inspect`）读取最后一个 `turn/start`，按本轮用户消息的 ID 区分新消息与正在运行中的引导；
    旧回合即使停在工具调用后，也不影响新回合 resume 原生会话。`input-delivery.mjs` 另外保存原生输入的提交阶段，
    启动失败时不会把已保存在 DSH、却尚未交给 harness 的指令漏掉。
  - `mirror-tools.mjs`：镜像工具，不做事，只等 harness 报告结果，让工具调用在 DSH 里显示成终端、diff、读文件、搜索等原生卡片。
  - `oar.mjs`：把 OAR 的记录流读成"步"（Claude 以 `message_stop` 为一步的结束，Codex 以每个工具调用为一步），以及启动、
    中断、关闭、模型列表、安装探测。
  - `commands.mjs`：在原生 Agent 作用域内接管 DSH 既有的 `/compact`，保留命令身份和原生控件；
    通过 `runMaintenance` 保留空闲边界，直到 OAR 释放 writer 后才让排队输入开始。
  - `drivers/claude.mjs`、`drivers/codex.mjs`：各 harness 的差别（工具名、访问模式怎么落实、环境变量）。
  - `cron-tools.mjs`（2026-11-17，2026-11-20 扩展）：harness 自己跑循环，看不到 DSH 的工具表，通过 OAR 的 `mcpServers` 提供宿主工具。每个会话有独立的 OAR `serveMcpTools` 本机服务；Claude 的 `CronCreate`、`CronDelete`、`CronList` 替换原生三个工具，任务由嘟嘟保存，见 [scheduled-tasks.md](scheduled-tasks.md)。所有 12 个路由同时获得 `question-tools.mjs` 的 `ask_user_question`，见下。每次启动都交给驱动 `hostTools`（`mcpServers`、`env`、`disallowedTools`、`launchArgs`），原生保留进程使用同一份配置。
  - `index.mjs`：按安装情况注册路由 `claude`、`codex`；每个会话只在选中该路由时才有镜像工具；设置存在 `providers.json`。
- **界面**（`host/dudu-plugin/client.js`，只用 DSH 公开的客户端接口，没改任何 DSH 包）：供应商下拉框占用聊天框上方
  `conversation.hero.agentPreset` 这个槽（优先级 -1，把原来的模式按钮挪到子槽里继续显示）；模型菜单通过包装
  `modelDirectories.directoryFor` 返回的 store，只留下当前供应商的模型，DSH 自己的菜单、搜索、推理等级都没动。
  供应商的选择写进会话日志（`model/selection` 事件）。这部分是一个单独的 Cordis 插件，依赖的服务缺失时只是不出现，
  不会影响手机控制和设置页。嘟嘟设置里的"供应商"页（DSH 自己的设置里没有）显示是否找到、版本、路径，可以启用/停用、指定可执行文件路径、重新检测。
  选择器左侧使用当前供应商自己的 Logo，复用侧栏与事项的 `AgentLogo`（16 px，跟随浅色/深色主题），切换供应商时同步更新。

## 一个对话里换智能体：照搬 T3 Code 的上下文交接（2026-12-09）

主人：「全搬过来」；Claude、ChatGPT（Codex）、Antigravity、DeepSeek（DSH 自己的循环）之间互相切换。来源是 pingdotgg/t3code @ ab70fea2，流程对照表在 `.local/designs/agent-switch-t3-2026-12-09/flow.md`。

- **切换只换模型**：右键「智能体」（手机长按）选了另一个智能体或模型，`assign.mjs` 的 `onSwitch` 调 `dsh.selectModel` 换掉这个 DSH 会话的模型，事项的智能体跟着改（`issues.switchAgent`，会话和项目不动）。这时什么都不发。
- **交接在下一轮开始时算**：`HarnessBridge.#begin` 每开一轮，用 `handoff/history.mjs` 从这个 DSH 会话的事件里认出每一轮是谁跑的，照 T3 的规则算出这个智能体还没看过的那几轮：它在这个会话里没有原生会话就全部交接（`full_thread_summary`），有就续上它自己的原生会话、只补它离开后的几轮（`delta_since_target_last_seen`），上一轮就是它自己的则不交接。DSH 自己的循环本来就读整段对话，切到它没有东西要交，但照样记一条（状态 `native`，`handoff/native-handoff.mjs` 听 DSH 的 `session/event`，只看事项的会话），桌面上同样画那一行。
- **怎么交**：预算、挑选、渲染照搬 T3（`handoff/handoff-budget.mjs`、`context-handoff-delivery.mjs`、`context-handoff-service.mjs`）。Codex 用自己的 `thread/inject_items` 把历史写成它会话里的条目（OAR 补丁 `codex-history.patch`，`oar.mjs` 在第一条提示前写入；不认识这个方法的旧 Codex 改为拼在提示前面）；其它智能体把交接内容拼在这一轮的提示前面（`User message:` 之后是主人这句话）。每轮只准备一次，交到哪个原生会话、带了哪些条目记在 `~/.dsh/dudu/context-handoffs.json`。
- **放不下就换新会话**（T3 `ProviderTurnStartService` 的恢复）：回来的智能体错过的内容放不进它原生会话剩下的窗口，或它上一次写入的结果不确定时，`#begin` 放弃那个原生会话，同一个智能体开一个新的，把整段对话（含它自己以前的几轮）作为一份 `full_thread_summary` 交给它（`planProviderSwitch({ fresh: true })`，记录 ID 带 `:fresh`）。窗口用量按每个智能体自己最近一轮记（`context-usage.mjs` 的 `usageOf(会话, 智能体)`，T3 记在每个 provider thread 上）；新开的原生会话按空窗口算。
- **读回省略的内容**：每个对话的工具服务上有 `thread_read`（T3 的 `t3_thread_read`），按交接里写的条目 ID 分段读回这个对话的记录。
- **桌面上的两行**（`ui/lib/context-handoff.js`；主人：「嘟嘟也区分待交接已交接」）：带着交接的那句话上方，一行占满宽度的「⇄ 已交接 · 原模型 → 新模型」（DSH 的 `conversation.chat.user.before` 位置，按那句话的 `rpcId` 对应记录）；选好另一个智能体、下一句话发出之前，紧跟在最后一条消息后面（和消息同宽，T3 的位置）一行「⇄ 待交接 · 原模型 → 新模型」，照 T3 的 `resolvePendingHandoff`：现在选的智能体不是最近一个开始的轮次所用的智能体。服务端 `nativeHandoffs.pendingOf` 回答，页面每 1.5 秒问一次 `/api/dudu/context-handoff/pending`。两行是分开读的：页面一读到这句话带的交接记录，「待交接」就在同一帧消失，不等下一次询问（2026-12-14 主人发现两行会同时出现约 1 秒；T3 的两行出自同一份状态，从不同时出现）。DSH 没有给插件「最后一行之后」的位置，所以这一行是用输入框上方 `conversation.input.dock` 位置里的小组件，按 `[data-conversation-content]` 找到这个对话的 `[data-chat-flow]`，把一个 div 接在它最后面，用 portal 画进去（流里有变化就重新接到最后；找不到流，比如 DSH 改了页面标记，就不显示，不退回别处，主人 2026-12-09 定的）。同一家里换模型不算（主人：「同一家里换模型不需要处理」）。这两行从 `providerUi` 挪到了插件主体里装，`dsh web` 里也看得到。
- **手机上的一行**（主人 2026-12-09 选方案 C，`.local/designs/phone-handoff-strip-2026-12-09/`）：只显示「已交接」，一行「⇄ 已交接 ✱ Claude → ◎ ChatGPT」，只写智能体名，不写模型名，不能点，放不下时先缩线、再省略名字。数据：声明了 `conversation.handoff` 的手机，在 `session.open` / `session.watch` 的 `transcript.entries[]` 里，带交接的那条 `type: 'user'` 上多一个可选字段 `handoff: { from: { agent, name }, to: { agent, name } }`（`native-bridge.mjs` 的 `transcriptFrom`，记录来自 `handoff/store.mjs` 的 `requestHandoff`）；记录晚几百毫秒才写好时，`onChange` 让正在看的手机重新收一次。没声明的旧版 App 一个字节都没变。
- **手机上的「待交接」**（主人 2026-12-14：「把待交接逻辑做上」）：选好另一个智能体、还没有消息带上它的时候，最后一条消息后面一行「⇄ 待交接 ✱ Antigravity → ◎ DeepSeek」，和「已交接」同一个样子；发出消息后它消失，变成那句话上方的「已交接」。数据：声明了 `conversation.handoff.pending` 的手机，`session.watch` 的回答里多一个可选的顶层字段 `handoffPending: { from, to }`（和 `handoff` 同形），来自同一个 `nativeHandoffs.pendingOf`；会话每次重画都再问一次，变了才重发；交接记录一写好（`onChange`）也重画。没声明的 App 什么都不变。

**验证（2026-12-09，真实 CLI，各自独立的临时 HOME，只用便宜模型）**，脚本在 `.local/verify/agent-switch-real-2026-12-09/`：

- 和主人在 T3 里同一组三句话（Claude Haiku → GPT-5.6-Luna low → Claude Haiku），`compare-t3.mjs` 把 T3 和嘟嘟各自交给原生会话的文本去掉 ID 后逐行对照：Codex 收到同样的「覆盖说明 + 历史条目」，Claude 收到同样的增量文本；Codex 的回答和 T3 里一字不差。差别只有四处：嘟嘟开事项时首句带标题；T3 多一条自己的「Preparing workspace」条目；读回提示里没有 `threadId`（嘟嘟的 `thread_read` 本来就只读当前对话）；工具名不带 `t3_`。
- Claude、ChatGPT、Antigravity（Gemini 4 Hydrogen low）、DeepSeek（Flash）四家 12 个有序组合，一个对话 13 轮：每轮给一个新暗号，并要求列出到目前为止的所有暗号，13 轮全部列全。交接记录 12 条，每次切换一条（切到 DeepSeek 的 3 条没有东西要交，状态 `native`），策略和覆盖的轮次都符合 T3 的规则。
- `thread_read`：首条消息超出交接预算（`DUDU_CONTEXT_HANDOFF_TOKEN_CAP=1024`）被省略后，Codex、Claude、Antigravity 都用它读回了消息里的暗号。这一步查出一个错：工具没声明只读，Codex 因批准策略 `never` 拒绝调用；已加 `readOnlyHint`，并补了单测。
- 回来的智能体窗口放不下时换新会话（上面「放不下就换新会话」）只有单测，没有真实模型的运行。
- 真实运行的凭据：Claude 和 agy 的登录在钥匙串里，临时 HOME 里放一个指向 `~/Library/Keychains` 的链接（`startDudu({ links })`）；还要把 `USER`、`HTTP_PROXY`/`HTTPS_PROXY` 传进去（否则 Claude 报 403）；DeepSeek 的 key 只拷 `refs.DEEPSEEK_API_KEY`，文件权限必须 600；链接要在 DSH 启动前放好，模型列表是启动时读的。

**和 T3 还不一样的地方**：

- 同一家里换模型（比如 Claude 的 Sonnet 换 Haiku）不处理，T3 画的「旧模型 → 新模型」那一行也不做（主人，2026-12-09：「同一家里换模型不需要处理」）。

## 官方 OAR 0.159.1 与 Claude 自己的提问工具（2026-12-28）

主人问为什么在嘟嘟里 Claude 从不发提问卡片，并否决了“往 Claude 里加一段说明”的做法（「你这么注入 prompt 是非常危险的」）；随后「升级吧。你挨个检查一遍」。

**提问。** Claude 自己的 `AskUserQuestion` 以前被禁用，给它的替代是 MCP 的 `mcp__dudu__ask_user_question`，它很少想起来用。0.159.1 能替宿主回答
（`userQuestions: 'host'`、`answerQuestion`），现在：

- Claude 2.1.274 及以上、不是只读的会话：放开 `AskUserQuestion`，同时把 `mcp__dudu__ask_user_question` 从这个会话里拿掉，所以只有一个提问工具，也没有多出任何说明文字。
  问题由 `oar-resident.mjs` 的 `answerQuestion` 交给同一个 `ctx.userQuestions.ask`，桌面和手机上的卡片不变；选项、多选、自填原样送回，全部跳过或关掉卡片算“拒绝回答”。
- 只读会话（Claude 的 `dontAsk` 会自己拒绝提问）和更旧的 Claude：和以前一样，用 MCP 的那一个。
- 停止、进程退出、Claude 自己撤回时，卡片消失。没有回合在运行时的提问直接拒绝，不会一直挂着。
- 别的 harness 不变（Codex 第二天也接上了，见下）。

`tests/claude-questions.test.ts` 用本机的 Claude 和脚本化的模型走完整条路。

**Codex 自己的提问（2026-12-29，主人：「接上呀。oar 都支持。」）。** Codex 0.107.0 及以上改用它自己的 `request_user_input`，走同一个入口、同一张卡片，MCP 的那一个同样拿掉，没有加任何说明文字。和 Claude 不同的地方：

- 这个工具在 Codex 里默认关着，官方标的是开发中；OAR 用 `features.default_mode_request_user_input=true` 打开它，只对嘟嘟启动的进程有效，不改主人的配置。
- 只读会话也能用：提问不是权限请求。
- 它只有单选（可以自填），没有多选；以前 MCP 的那一个有。
- Codex 不为提问报工具项，只发一个请求。对话里的那条记录由 `CodexNormalizer.requestCall` 从请求补上，结果是送回 Codex 的答案。
- Codex 自己的存储里也没有这条提问，所以 `native/sync.mjs` 比对两边历史时跳过它（`unstored`）；不跳过的话，在终端里接着聊的内容再也同步不进来。

用打包后的插件和真实模型测过：选一个、自填、全部跳过、停止、停止后再问、只读、重开后再问，都通过（`codex-ask.mjs`）。同样三句没有点名工具的话，旧版 0 次弹卡片，新版 2 次（`codex-ask-compare.mjs`；
每句只跑了一次）。没有在 DSH 窗口和手机上看过。测试：`tests/codex-questions.test.ts`（本机的 Codex，脚本化的模型）和 `tests/native-sync.test.ts` 里的一条。

**一起修的旧问题。** Codex 的对话在进程不在时（深度睡眠、重启桌面）改了访问模式，恢复后仍按旧的模式运行，比如改成只读后仍是完全访问。现在恢复时把当前模式一并告诉它
（`codex-session.patch`）。进程还在时改模式一直是对的。

**逐个检查。** 每个都从打包后的插件启动，跑：调用一次命令、同一进程再问一句、新进程恢复、停止、停止后再问。升级前的版本用同样的步骤对照过，结果一致。

| | 版本 | 怎么测的 | 结果 |
| --- | --- | --- | --- |
| Claude | 2.1.358 | 真实模型 | 通过；另测三种访问模式下的提问、后台命令和子智能体 |
| ChatGPT（Codex） | 0.174.0-alpha.17 | 真实模型和脚本化模型 | 通过；另测新开和恢复时的访问模式 |
| Pi | 1.4.0 | 真实模型 | 通过 |
| Antigravity | 1.6.4 | 真实模型 | 通过 |
| Grok | 1.0.89 | 真实 CLI，脚本化模型 | 通过 |
| Kimi | 2.9.1 | 临时安装，脚本化模型 | 通过 |
| OpenCode | 1.19.6 | 临时安装，脚本化模型 | 通过 |
| Qwen | 0.33.1 | 临时安装，脚本化模型 | 通过 |
| CodeBuddy | 2.192.0 | 临时安装，脚本化模型 | 通过 |
| Devin、Factory | 3000.15.14、1.42.0 | 没有登录 | 只测到能启动并提示登录 |
| Qoder | 1.2.6 | 没有登录 | 启动时被拒绝（`Qoder refused initialize`），没有提示登录 |

**查出并修好的旧问题**（同一天；0.120.0 上也有）：

- CodeBuddy 的每条命令都失败：它给的 `command` 是整行命令，没有 `args`，OAR 却当程序名执行（`spawn echo kiwi-42 ENOENT`）。`codebuddy-terminal.patch` 打开 OAR
  已有的 `terminalShellCommand`（Grok、Devin 本来就开着）。它唯一的一段文字结果不再显示成 JSON（`contentText`）。
- Kimi 的命令卡片显示终端编号：它把“运行命令的终端”当结果。`UniversalNormalizer` 换成它从那个终端读到的输出和退出码。
- Pi 和另外九个从第二轮起晚约 5 秒结束：宿主在等一个它们不发的回执。它们自己不会开新的一轮（`ownTurns: false`），OAR 把消息发出去的那一刻起就是这条消息的回合。
- Pi、Antigravity 点停止后马上发的消息被当成已中断：现在等停掉的那一轮真正结束再发（`OarResident.stopSettled`）。CodeBuddy 在停止后 500 毫秒内会把收到的消息直接当作
  已取消，所以对它至少等 700 毫秒（`stopRestMs`）。
- Grok、CodeBuddy 停止后命令还在后台跑：命令是 OAR 替它们跑的，停止时一并结束那一轮启动的（`endsCommands`，OAR 的 `endTurnProcessesOnAbort`；CodeBuddy 的由补丁放开）。
  同一轮里放到后台的命令也会结束。

**还在的：** Codex 停止后，正在跑的命令留作后台终端，下一条的回答会马上出现，但那一轮要等命令跑完才算结束（`sleep 25` 约 24 秒）。这是停止时保留后台工作的现有规则，主人决定不改（2026-12-28：「不改」）。

### 后台命令和工作期间发的消息（2026-12-29）

12-28 的逐个检查只跑了一条很快结束的命令，后台命令只测了 Claude，所以没发现 Antigravity 开着服务器会一直卡住（经过见「Antigravity 的后台命令」）。这次每个都从打包后的插件启动，
跑 `scripts/check-harness-background.mjs`：最后一条命令运行期间发消息、两个不会结束的服务器、单独停掉一个、停止、停止后再问。

| | 结果 | 单独停止一个后台命令 |
| --- | --- | --- |
| Claude 2.1.358、ChatGPT（Codex）0.174.0-alpha.17、Antigravity 1.6.4、Grok 1.0.89 | 通过 | 可以 |
| Pi 1.4.0、Kimi 2.9.1、OpenCode 1.19.6、Qwen 0.33.1、CodeBuddy 2.192.0 | 通过 | 不可以：它们不上报后台命令，后台任务里也看不到 |
| Devin、Factory、Qoder | 没有登录，没测 | |

除 Antigravity 外，没有哪个会一直卡住。一起查出并修好的：

- **Claude 的回答不显示。** 最后一条命令运行期间发的消息，Claude 会在写完当前回答后另起一轮来回答，而 DSH 的这一轮已经结束，那个回答就没有显示。现在还有消息没被接收时，这一轮不结束（`oar.mjs` 的 `goesOn`）。
- **消息发不出去。** 工作期间不能接收消息的供应商（`steering: false`），只要还有后台命令在跑，排着的消息就一直不发。现在它一答完就发（`HarnessBridge.waitForBackground` 的 `unsent`）。
- **Grok** 停不掉单个后台命令：命令是 OAR 替它跑的，现在由 OAR 结束（`acp-opening.patch` 的 `stopTerminalTasks`）。
- **Kimi** 转入后台的命令，卡片显示失败：现在按已转入后台正常结束（`openBackgroundCalls`）。
- **CodeBuddy** 的命令卡片只有开头几个字母：等参数传完再显示（`streamsInput`）。
- **Pi** 同一轮里的两个回答连成一段：现在分段。

0.7.2 在脚本里加了排队的消息（上表九家都通过，版本相同），又查出一个：**Grok、Antigravity** 有后台命令又正在工作时，收到的消息被直接插进当前这一轮，违反 `steering: false`，
插件又一直当它没被接收，这一轮就再也不结束，服务器停了也一样，之后排队的消息都发不出去。现在和没有后台命令时一样，等它答完再发（`pushUserMessage`）。

还在的限制，都不会一直卡住：

- 命令以单独的 `&` 结尾、又没有把输出转走时，Kimi 等 60 秒，CodeBuddy 和 OpenCode 等 120 秒，到它们自己的时限才继续。期间可以停止。
- Claude、Pi、OpenCode 用 `&` 启动的服务器，关闭会话后仍在运行，这是它们自己的行为。

## 原生 Agent 使用 DSH 提问框（2026-11-20）

主人要求 Codex 等其他 Agent 一并接入。此前 Claude 的 `AskUserQuestion` 明确禁用，Codex 的原生
`item/tool/requestUserInput` 由 OAR 返回空答案，DSH 的 `ask_user_question` 没有交给原生进程。
当时固定的 OAR 0.120.0 仍无公开通用回复入口，因此这里不解禁无法作答的原生控制请求（Claude 的从 2026-12-28、Codex 的从 2026-12-29 起解禁，见上）。

`question-tools.mjs` 给 Claude、Codex、Pi、Grok、Kimi、OpenCode、Antigravity、CodeBuddy、Devin、
Factory、Qwen、Qoder 统一提供 MCP `ask_user_question`。问题参数取自当前 Agent 可见的 DSH 工具 schema，
调用现有 `ctx.userQuestions.ask`，弹出 DSH 原生选择框。单选、多选、自填和明确跳过的完整答案作为同一
MCP 工具调用的结果回到原生 Agent；不伪造用户消息，不启动新的模型轮次。原生 CLI 自己的其他提问工具
不因此获得 OAR 回复能力；Agent 使用这里新增的宿主工具。

Codex、Pi、Factory、Qwen、Qoder 直接使用 OAR 的认证 HTTP MCP 服务。Claude 和六个 ACP 路由使用
`mcp-stdio.mjs`：现有 MCP SDK 的 stdio Server 连接同一服务，仅提供工具列表和这些工具的调用。
这样不依赖各家 ACP 是否声明 HTTP 能力，也避开 Claude HTTP 传输对静默响应的 60 秒超时。
Antigravity 会将 MCP `env`/`headers` 写入自己的数据库，
所以 stdio 配置只带程序路径和环境变量名；地址、认证值通过 OAR 的原生启动环境传递，不放在 MCP 配置、
argv 或日志里。没有改上游协议，没有新的 OAR 补丁或依赖。

SDK stdio 辅助进程的工具调用等待期限使用 Node 支持的最大定时器值；Claude 沿用其原生 stdio
工具期限。Codex 的原生 MCP 工具默认也只等待 60 秒，因此只给这个 `dudu` 服务设置
`tool_timeout_sec=2147483`，通过现有 OAR `launchArgs` 传递原生 `-c` 选项；不修改用户配置或其他
MCP 服务的期限。app-server 启动时先拿到真实本机端点与 `enabled=false` 的有效表，OAR 在
`thread/start` / `thread/resume` 合并认证头和 `enabled=true` 后才连接，认证值不进入 argv。
取消仍由调用和运行 signal 立即结束，与等待期限无关。

DSH 在模型开始流式返回前冻结本步可执行工具。已知的宿主 MCP 工具预先建立镜像，并在
`turn/start` / `step/start` 按实际供应商核对：新会话的初始供应商可能在 `agent/created` 之后才填入
AgentOptions，且没有 `model/selection` 事件。只在流式调用时注册、或只监听模型切换，都会使首次调用
误记 `UNKNOWN_TOOL`；原生 MCP 一侧虽然收到答案，DSH 展示的工具结果却不正确。

harness 自带的 MCP 工具和按需加载的工具不在目录里，也要在调用它的那一步之前登记（2026-12-28，`host/providers/expected-tools.mjs`）。名字有三个来源：
本会话里这个 harness 调用或加载过的（会话恢复、DSH 重启后）；Claude 的 `ToolSearch` 刚加载的（目录里 `loads`，结果一到就登记）；
以前没有任何预告就被调用过的（`~/.dsh/dudu/called-tools.json`，每个 harness 最多 100 个）。最后一类工具在这台电脑上第一次被调用时仍会误记一次。
DSH 的工具表每变一次，就在会话记录里重写一份 `request/header`（实测约 390 KB），一次登记好也减少这些写入。
用 2026-12-22 到 12-28 的 156 个真实会话回放：误记从 300 次降到 15 次。

每个工具调用绑定确切的 DSH Agent、当前运行 signal、MCP 请求 signal 和宿主服务 lifetime；
停止、断开、换 Agent 或卸载会取消尚未回答的请求，不以空答案代替取消。DSH 服务继续验证调用者是
当前存活的根 Agent。原生子智能体共享其根会话的 MCP 配置，不是另建一个可以越过 DSH 边界的人类交互服务。

`native-questions.mjs` 同时保留阻塞请求的临时列表，合并 DSH 已持久化的继续提问投影，以 call ID 去重；
手机从现有会话快照收到问题变化，沿用现有问题界面和作答接口。显式的 `dudu_execute` 会话提问查询和
作答操作也使用同一请求。问题未回答时不写入额外 Activity；原生工具调用及其结果仍由现有镜像日志保存。

验证：相关定向单测通过，覆盖 12 路工具配置、认证的 OAR HTTP MCP 与真实 SDK stdio 进程通信、
多选/自填/跳过、会话隔离、停止/断开/切换撤销、手机快照及显式 Dudu 作答。另用 Desktop 的 Electron
以 Node 模式重复通过 stdio 通信检查。lint、typecheck、插件打包及仓库外安装包导入检查通过，
其中安装包检查也加载独立打包的 stdio 辅助模块。

主人随后明确要求 DSH web 验证。本轮使用 Desktop 自带 DSH **0.2.2-rc.5**、独立 HOME/DSH_HOME、
真实 Chrome 和真实 Claude **2.1.329** / Codex **0.169.0** 进程，模型脚本化检查三题的单选、多选、
自填，核对实际工具结果包含原始 ID、选项和文本；两端停止待答问题后都能正常续聊。Claude 的 HTTP
版本实测在 **60,102 ms** 报 `The operation timed out`；切到 SDK stdio 后，等待超过 **94 秒**
再提交仍成功。记录和截图在 `.local/qa/harness-questions-2026-11-20/`。

另一次全新隔离会话实际调用已配置的 **GPT-6.2-Sol**：模型通过 Codex 工具搜索发现 MCP 工具，
原生提问停留超过一分钟后选择 Beta，DSH 的同一工具结果为
`{"answers":[{"id":"live-choice","selected":["Beta"]}]}`、`isError=false`，模型随后回复
`LIVE_ANSWER: Beta`。这次检查也覆盖没有 `model/selection` 事件的新会话首轮注册；
不是只凭模型的结束语判断成功。Claude 的远端模型未在这次隔离检查中调用。

手机问题界面后续已按主人选定的 v4 A 入口和 Android A 设计实现为原生底部弹窗，
复用同一作答接口，关闭保留当前题与未提交的答案，见 [mobile-questions.md](mobile-questions.md)。
没有更新正式 Desktop、安装手机或进行本轮手机 UI/E2E；
其他供应商目前只有协议与配置检查，没有逐一调用真实模型。

## 长会话切换模型被 DSH 自动压缩拦住（2026-11-18）

DUD-5 从 `auto/gpt-6.1-sol` 切到 `codex/gpt-6.2-sol` 后，日志先记录了 `model/selection`（seq 57101），
随后 `turn/end`（seq 57111）以 `MODEL_SWITCH_COMPACTION_FAILED` 结束，保留原来的模型。请求还没进入
Codex 的模型执行。压缩的失败是网桥对 DSH `purpose: 'compaction'` 的拒绝，与 OAR 的原生 `session.compact()`
是否可用无关；后者仍由 `/compact` 调用。

根因：网桥为了把上下文管理交给原生 harness，给 DSH 的展示历史填了 `10_000_000` 的占位容量。当前 DSH
0.2.2-rc.3 在模型切换时，用新请求头重新估算完整 surface，达到 80% 就先做 DSH 摘要。这个会话的 surface
已约 868 万 token，另有工具声明；Codex 原生上下文最近的请求使用量约 9.6 万 token。DSH 的展示历史
没有随着原生压缩缩短，所以越过占位门槛，错误进入 DSH 的摘要流程。普通步骤也会重复失败，只是宿主会记录警告后继续，
切换模型则会直接报错。

当前宿主的适配器协议要求容量是正整数，没有“由外部 harness 管理上下文”的免自动压缩选项，省略容量同样会让模型
切换报错。网桥改用 `Number.MAX_SAFE_INTEGER` 表达仅供宿主使用的无实际限制占位值，并防止驱动的原生容量覆盖它。
这不是模型真实窗口，也不会扩大原生窗口：原生 CLI 继续检查真实限制并自动压缩，网桥只提交新输入并 resume 原生 ID。
没有让 DSH 摘要返回伪成功，没有改会话日志或删除历史。

验证：新增单测用上述历史规模检查宿主压力边界，覆盖驱动不带容量和带原生容量两种情况，并确认新模型 ID、新输入和原生
会话 ID 正确交给驱动；该用例在旧实现失败、修复后通过。相关续接、中断、失败和原生手动压缩的定向单测共 6 条通过。
未调用真实模型，未跑 DSH/browser E2E；尚未更新正式 Desktop。

## 从 Codex、Claude 换到 DSH 自己运行的模型：摘要不再被拒绝（2026-12-11）

一个很长的 ChatGPT（Codex）对话换到 DeepSeek，每轮都报 `MODEL_SWITCH_COMPACTION_FAILED`：「Manual compaction is not available for ChatGPT through OAR」，界面上是「待交接 GPT-6.2 Sol → DeepSeek-V4.1-Flash」。

原因：DSH 在换模型时，把整段展示历史按新模型的真实窗口估算，超过就先做摘要（`compaction-basic`，`purpose: 'compaction'`）。摘要用的是「最近一次请求的模型」，也就是还在 ChatGPT 的网桥。网桥对这个请求一直是拒绝（原生 harness 自己管上下文，不该由 DSH 摘要），于是整次切换失败，原模型保留。换到 harness 本身不受影响（它们的窗口是占位值，永远不触发）；只有换到 DSH 自己运行的模型（DeepSeek 等）才会走到这里，历史短时估算不过线，所以前面的 12 组切换检查都没碰到。

做法：网桥不再拒绝，改为回答一份「交接摘要」：和换智能体时交给另一个智能体的是同一份（`handoff/` 下 T3 的预算和渲染，`HarnessBridge.compactionDigest`），已结束的轮次在预算内按时间选取，省略的部分写明可以用 `thread_read` 读回。预算取 DSH 给摘要的输出上限和 `DUDU_CONTEXT_HANDOFF_TOKEN_CAP`（默认 16,000）中较小的，至少 1,000。不启动 harness、不调用模型。手动 `/compact` 不变：harness 没有 `compact` 时仍然报「Manual compaction is not available」。

没有被修的：如果 DSH 找不到能把上下文压到阈值以下的范围（比如单条消息就超过新模型的窗口），摘要之后仍会失败，这是 DSH 自己的判断。验证：`tests/harness-bridge.test.ts` 新增一例；没有用真实模型切换。

## 大 Claude 对话的同步：从末尾回找（2026-12-11）

一个 1.35 GB 的 Claude Code 对话（已关联到 DSH 会话）每次同步都整份读进内存，几次把 DSH 宿主的堆顶到上限（`FATAL ERROR: JavaScript heap out of memory`）。

现在，对超过 128 MB 的已关联 Claude 对话：DSH 会话日志里记着最后一条已导入的消息（其 id 是 Claude 记录的 uuid），从原文件末尾往回找这条记录（`host/providers/native/claude-anchor.mjs`，每块 1 MB，最多回找 32 MB），找到后从它所在的那一轮读到末尾（`readClaudeHistory` 的 `from`），只对这一段做同步。找不到、距离末尾超过 32 MB、或对话回退到了读取范围之前时，不读整份，而是写一行日志说明原因（`[dudu] Claude sync skipped (...)`），并且一小时内不再尝试。

日志：每种情况每 10 分钟最多一行；成功同步的那一行写明回找读了多少 MB、读取段多大、轮次数、写入了什么或为什么推迟。

支持 `openAtRevision` 的 DSH SQLite 存储可按序号读取已落盘的冷会话。同步从日志尾部找到最近一次导入的 Claude UUID 和序号，用同一段 DSH 记录核对已经导入的消息。拿到写锁后再次核对日志位置，连续追加并落盘，再发布更新。一旦日志在两步之间被推进，本次追加延期。尚在 DSH 中运行的会话沿用实时发布，旧存储、首次导入和旧归档恢复沿用 DSH 的常规读取。测试覆盖旧存储与索引存储的增量同步，以及并发追加后的重试。

## 官方 OAR 0.120.0 与九个新供应商（2026-11-19）

主人（2026-11-19）：“OAR 供应商全面接入……目前 oar 已经支持了大量的供应商”，随后 “接着做完把，oar 升级，然后接入”。

### OAR 0.105.0 → 0.120.0

0.120.0 内置 15 个 runtime，比 0.105.0 多 Devin 和 Factory Droid。七份补丁都保留（上游仍没有这些功能）：四份原样适用，
`claude-defaults`、`codex-session`、`session-controls` 三份因上游挪动了上下文而重做，做法和校验值见
`packages/oar-adapter/README.md` 的 “Upgrade to 0.120.0”。锁文件只变了 OAR 自己的依赖树：Pi 的 SDK 从 1.5.0 到 1.5.2，
新增 `gray-matter`，OAR 因 `js-yaml` 版本不同被 npm 放到 `packages/oar-adapter/node_modules/` 下。
打包后 `providers/oar-runtimes.mjs` 从 0.6 MB 变成 1.95 MB（多出九个 runtime、ACP 的 SDK、zod、js-yaml），Pi 的包没有变大多少。

上游在这 15 个版本里对已接的三家的改动，和宿主有关的：

- Claude 的 `queue()` 现在总由 OAR 自己保管输入，空闲时作为一个新的 `prompt` 发出。宿主里 “Claude 把运行中收到的消息排在后面
  单独答一轮” 的那条路径（`queuesSteer`）依赖这里，目前只有脚本化的单测覆盖，需要用真实的 Claude 发一条运行中的消息确认一次。
- Codex 被中断后再 `queue` 会以 `no_active_turn` 被拒，宿主把它记为 “未送达”，下一轮会重新带上。
- 模型不一致时 Codex 和 Pi 抛 `ModelConfirmationError`，文字不变。事件种类没有新增（`contracts/session.d.ts` 一字未变）。

### 九个新供应商共用一个驱动

Grok、Kimi、OpenCode、Antigravity、CodeBuddy、Devin（这六个走 ACP）、Qwen、Qoder（stream-json）、Factory（droid 自己的协议）
在 OAR 这一层给出的记录是同一种，所以宿主只写了一个驱动：`drivers/universal.mjs` 和 `drivers/universal-tools.mjs`，
每家只是一行定义（OAR 的 runtime、可执行文件的环境变量名、没登录时的提示）。以后 OAR 再加 runtime，加一行即可。

没接的三个：DeepSeek Harness（就是 DSH 自己）、Pi Durable（宿主托管的持久会话，实验性，Pi 已经接了）、Cursor
（没有可执行文件，要把 `@cursor/sdk` 和它的原生包打进插件，登录也是 SDK 自己的一套，和 Cursor 编辑器、CLI 的登录无关）。

- **工具怎么画**：各家工具名都不一样（`run_terminal_command`、`Bash`、`run_shell_command`……），而且随版本变。驱动不认工具名，
  认 “这是什么动作”：先用 OAR 自带的 `classifyTool`（它记录了每家每个工具属于哪类、命令和路径在哪个字段），不认识的再看 ACP
  调用自带的 `kind`，最后才按名字猜。每家固定九个镜像工具 `<id>_<动作>`（执行命令、读文件、改文件、搜索、搜网页、取网页、
  子智能体、MCP、其他），用 DSH 已有的卡片：终端、diff、通用卡片。原来的工具名和输入留在调用里（`tool`、`input`）。
- **访问模式**：这九家都由 OAR 以各自的 “全部放行” 方式启动（没有人能回答审批），OAR 也没有可验证的沙盒或禁用工具通道
  （ACP 的五家直接拒绝禁用列表；Qwen、Qoder、CodeBuddy 能传，但名字写错会被静默忽略，没有真机无法确认）。所以
  **只读模式下不启动**，直接报 `<名字> cannot be kept read-only. Choose another access mode to use it.`，
  不会出现选了只读却仍然能写的情况。其他模式不加限制，和 Pi 的 “工作区内修改” 一样。
- **反向请求**：这些 runtime 的终端、审批请求由 OAR 自己回答。宿主原来把任何 “harness 向宿主提的请求” 当成没人能回答而结束回合
  （对 Claude、Codex 是对的），现在驱动可以声明 “OAR 已回答”（`autoAnswered`），否则 Grok 每跑一条命令回合就会被结束。
- **运行中发的消息**：不插进正在跑的回合，等这一轮结束后作为下一轮发出（`steering: false`）。原因是 Grok、OpenCode 的插话
  如果没赶上当前回合，会变成 harness 自己另起的一轮，DSH 不会等它，回答就丢了。顺带修了桥里的一个缺口：不能插话的 runtime
  原来会把这条消息记成 “已送达” 然后丢掉，现在如实返回 “没送”，由下一轮带上（`harness-bridge.mjs` 的 `forward`）。
- **Antigravity 的启动取消**：恢复会话时收到停止请求，OAR 关闭自己启动的 ACP 进程，等它退出后结束该轮。DSH `0.2.2-rc.5` 保留已经排队的输入。发送新消息启动下一轮时，保留的输入会在同一原生会话处理。
- **开场不带参数的调用**：ACP 的工具调用常常先开场、参数后到（Kimi 开场什么都没有，OpenCode 的 shell 开场只有目录）。
  驱动等参数到了再画卡片；一直没有参数的调用在结束时补画，不再被丢掉。
- **没有**：后台任务和子智能体的单独显示、额度读取、侧栏里浏览和载入它们已有的会话、单写者检查（终端里同时写同一个会话要自己当心）。
  手动 `/compact` 走 OAR 的 `compact()`，OAR 没给这个能力的 runtime（Kimi、CodeBuddy、Antigravity、Devin、Qwen、OpenCode v1）
  会如实说不支持。`/goal` 走桥里和 Claude、ChatGPT、Pi 相同的约定，没有对这九家单独验证。
- **harness 自己重试时没有提示**：Grok 遇到 503 会自己重试最多 15 次，这期间 OAR 不报任何事件，DSH 里只看到一直在运行。

### 各处的名单

- 宿主的名单是 `catalog.mjs` 的 `HARNESS_IDS`（事项的智能体 `AGENTS` 由它生成）。桌面界面的名单是 `ui/issues/model.js` 的 `AGENT_NAMES`，
  手机和 Android 的名字、标志由脚本从它生成（`sync-agent-assets.mjs`、`sync-android-assets.mjs`）。`client.js` 的外壳不能 import，
  仍是一份字面量。`tests/harness-lists.test.ts` 检查这几处的 id、顺序和名字一致。
- **没装的不占地方**：聊天框的供应商下拉框、事项的智能体菜单本来就只列找到并启用的。定时任务窗口原来把没装的也列出来置灰，
  现在新接的九家只在可用时才列（Claude、ChatGPT、Pi 没装时照旧置灰，现有用户看到的不变）。供应商名单还没读到时，
  各端只列常用的四个（`USUAL_AGENTS`），不会先闪出十三个。
- **找到的全部自动启用**（主人 2026-11-24：“安装嘟嘟插件启动后检测到的全都自动启用”；2026-11-19 起新接的九家曾默认关闭）：插件启动时检测到的
  每一家都直接打开，主人可以在设置里关掉。只有 “找到了” 并且 “开关开着” 的才会出现在新建事项、下拉框和定时任务里；没装的即使开关开着也不会出现。
  `providers.json` 只记和默认不同的选择（现在默认都开，关掉的记在 `disabled`；以前打开九家时写进 `enabled` 的不用迁移）。九家里没找到的照旧在
  供应商页折成一行（驱动的 `folds`）。
- **设置里的 “供应商” 页把没找到的折起来**（主人选的方案 C，设计稿 `.local/designs/providers-fold-2026-11-19/`）：新接的九家里没找到的，
  收成卡片下面的一行 “未找到 N” 加它们的标志，点开后另成一张卡片。Claude、ChatGPT、Pi 不管找没找到都各占一行（和以前一样）；
  折起来的某一家被找到后自动回到上面。手机上没有供应商设置页，没有可折的东西。
- 标志取自 OAR 自带的品牌图（LobeHub lobe-icons，MIT；Qwen、Factory 各有出处），许可在 `licenses/agent-marks.txt`、`licenses/qwen-code.txt`
  和打包后的 `THIRD_PARTY_NOTICES.txt`。Factory 只画字形，Antigravity 画成单色轮廓，和原图不同。

### 验证（2026-11-19）

- **单元**：`tests/universal-driver.test.ts` 13 项全过（九家的名单和各处一致；动作归类；各家输入归一；卡片；参数后到和无参数的调用；
  OAR 已回答的请求不结束回合而 Claude 的仍然结束；只读被拒且没有进程启动；运行中的消息不插话）。桥的修复有一条单测，
  去掉修复即失败。相邻的 `pi-driver`、`oar-driver`、`harness-bridge` 45 项全过；OAR 升级的回归 11 个文件 88 项全过。
- **这台电脑上的真实 CLI**（只有 Grok 装着）：九家的探测如实返回（Grok 可用，其余未找到）；经驱动向 Grok 列出两个模型和思考等级；
  在临时目录里跑了两轮真实对话：会话建立、消息送达、失败归类和收尾都正确，但两轮都没到模型回答，
  因为这台电脑的 Grok 本身用不了（`grok-4.6` 的中转返回 503 无可用渠道，`grok-4.5` 返回 401 未登录）。
  第二轮显示的是 `Grok is not logged in. Run \`grok login\` in a terminal.`。两个探测会话已用 `grok sessions delete` 删除。
  Grok 在被启动时自己从 1.0.4 更新到了 1.0.89。
- **打包和各端构建**：`npm run package:desktop` 通过，包在仓库外能加载（7.4 MB 变 7.8 MB）；`npm run native:build` 通过，
  手机装了 build 139；`npm run android:build`（编译、单测、lint）通过。lint、typecheck 干净
  （`ui/tasks/TasksDialog.jsx` 里两条 react-hooks 报错是原有代码的，不在这次改动的行上）。
- **隔离的 dsh web**（主人 2026-11-19：“跑吧，做个快速的更新验证”；Desktop 自带 CLI 0.2.2-rc.3，独立 HOME，真实的 Claude 2.1.326、
  Codex 0.169.0、Pi，只脚本化模型，日志在 `.local/verify/oar-0120/`）：
  - 升级回归 `claude-stop`、`harness-failures`、`harness-resume`、`pi-provider` 共 33 项，32 过，4 分 22 秒。
    失败的一项是 `pi-provider` 里 “供应商开关后各处的智能体列表跟着变”：它一上来在看板里找 “New issue” 按钮，而看板现在默认是会话布局，
    按钮收在折叠菜单里（11 月 18 日看板改版后的样子），测试还是旧找法。页面本身正常：四个区域都在，页面报错 0 条。
    这一项没有在改动前的树上跑过对照。
  - Claude 运行中收到消息（上面说的 `queuesSteer` 那条路径）：消息到了 Claude 一次、得到回答、同一个 Claude 会话、
    DSH 里一轮正常结束。这是不进仓库的小检查（`claude-midturn-lite.e2e.test.ts`）。
  - 真实 DSH 里十二个供应商都列出，Claude、ChatGPT、Pi、Grok 是模型目录里的路由，没找到的八个不是；设置里的 “供应商” 页十二行、
    十二个标志都画出来了（截图 `settings-providers.png`）。
  - Grok 在测试自己的 HOME 里没有登录：DSH 里这一轮 0.8 秒内以 `Could not start Grok: Authentication required` 结束。
  - 这一轮里 Pi 用的是仓库 `node_modules/.bin/pi`（1.5.2，随 OAR 升级带进来的），不是电脑上装的 1.4.0。
  - 默认关闭和折叠做完后又看了一次真实页面（`providers-fold.e2e.test.ts`，英文界面，截图 `fold-en-closed.png`、`fold-en-open.png`）：
    上面是 Claude、ChatGPT、Pi、Grok 四行，Grok 的开关是关的；折叠行是 “Not found 8” 加八个标志（12px、中等字重、灰色，高 24px，
    文字比行里的名字靠左 1px，和别的分组小标题一样）；点开是十二行；把 Grok 打开它才成为路由，再关掉就没了；页面报错 0 条。
    中文界面只看过代码渲染的设计稿；新建事项里的智能体列表没有在真实页面里点开看，只查了它读的 `providers/state`。
- **没验证**：任何一家真实跑出文字和工具调用的成功路径（工具卡片只按 OAR 记录的字段和脚本化的帧测过；Grok 可以在隔离的
  `GROK_HOME` 里指向脚本化模型来补这一条，还没做）；另外八家没装，一条真实命令都没跑过；电脑上装的 Pi 1.4.0 配新的 OAR；
  Windows；装进 Desktop；模拟器和手机上的界面；没跑全量单测和其余的 e2e。

## Claude 的任务列表（2026-12-28）

主人：「我从 dudu 里面启动你的时候可以有这个 todolist 么，dsh 会话是支持这个的」，范围是「只接 Claude」，Codex 不变。

- **打开工具**：Claude Code 以 `-p` 运行时默认没有任务工具。会话的环境变量 `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` 打开
  `TaskCreate`、`TaskUpdate`、`TaskGet`、`TaskList`（2.1.358 核对；它们按需加载，模型先用 `ToolSearch` 取）。
- **写进 DSH**：`drivers/claude-todos.mjs` 在每次成功的调用后，把整份列表写成 DSH 自己的 `todo/write` 事件。Desktop
  输入框上方的任务栏和两个手机 App 本来就读它，没有新界面。
- **列表从哪来**：Claude 一次只改一条，用编号指认。列表保存在内存里，DSH 重启后从会话日志里的调用和结果还原。上一份
  全部完成后，新一轮再建任务就是新的一份；换了原生会话也是新的一份。

## Claude 手动压缩误报命令变更（2026-11-20）

主人截图中的 `Claude commands changed between provenance validation and the compaction boundary` 已在正式记录里找到：
DSH 于 2026-11-19 23:50:36 发起压缩，Claude 2.1.326 于 23:51:58 写下根会话的手动 `compact_boundary`，
343,113 token 压到 12,517，耗时 77,362 ms；DSH 于 23:52:00 把命令记成错误。
这次压缩已经完成。留存的记录没有原始命令目录推送，不能断言当时具体是哪条 skill 发生了变化。

原因在官方 OAR 的 `runtimes/claude/compaction.js`：收到任何 `system/commands_changed` 都增加校验版本，
不查看推送里的 `/compact` 是否仍为内置命令；版本一变就把本次压缩判失败。已安装 Claude 的协议定义说明该事件推送的是完整目录，
发现或重载其他 skill 同样会触发。用相同内置 compact 加一条无关 skill 的推送，可以在修改前稳定复现误拒绝。

兼容修正放在 `claude-session.patch`，通过 `upstream.json` 的输入/输出哈希构建，未改官方依赖：
只在完整目录无法确认内置 compact、compact 消失或出现项目/用户覆盖时使校验失效；无关命令变动不影响。
不明来源的变更即使随后恢复也不抹去。最初的内置命令查询、同一命令开始、根会话手动压缩边界和成功结果仍然必需，
原生失败、没有边界、其他命令的结果和取消不会被报成成功。没有自动重发 `/compact`，也不修改已存的错误行或聊天历史。

验证：`tests/oar-compaction.test.ts` 的 3 个纯逻辑用例覆盖查询/发送之间、执行前、压缩中、边界之后的目录变化，
以及命令覆盖、目录缺失、恢复覆盖后的拒绝、原生失败和缺少手动边界；已有 writer 释放回归通过。
适配器可复现构建、官方依赖不变和补丁校验的 5 个用例、lint、typecheck 及 Desktop 打包后的离仓导入检查通过。
未运行真实 DSH、浏览器、真实模型或端到端压缩，未安装到正式 Desktop。

## 官方 OAR 0.105.0 与 Pi 供应商（2026-11-14）

主人（2026-11-14）：“嘟嘟供应商，将 PI agent 添加进来……OAR 升级到最新版吧，另外看看 OAR 现在支持哪些 agent”，并要求测：开关供应商时分配智能体、新建事项等处的列表增减；后台任务、子智能体、各种响应；步数、token；压缩；目标。

### OAR 0.92.0 → 0.105.0

依赖和锁文件只变了 OAR 一项（它自己的依赖没变，只有可选的 `@cursor/sdk` 对等依赖从 1.2.0 变成 1.3.1）。补丁碰过的 23 个文件里，12 个上游一字没变，9 个有 2 到 32 行的小改动，2 个是补丁自己新增的。`claude-session`、`codex-session`、`process-ownership` 原样适用；`session-controls`、`claude-defaults`、`codex-subagents` 各有一两处上下文被上游挪动，按新文件手工重做，`upstream.json` 的校验全部重新记录（做法和一个坑见 `packages/oar-adapter/README.md`）。

上游行为变化和对宿主的影响：

- Codex v1 派生子智能体的调用（`collabAgentToolCall`）现在也作为工具调用事件报告。`CodexNormalizer` 对认不出的条目返回空，所以界面不变，子智能体照旧通过 `task_*` 事件进团队。单测 “进行中的 spawn 不产生任何事件” 改成 “不产生 task 事件”。
- `deliver()`：回合刚结束、状态还显示同一回合在跑时的插话改为排队，不再被拒；被拒的控制多了 `failure` 分类；输入超过字节上限会提前拒绝。
- 官方 `compaction.js` 和 0.92.0 一字不差：`/compact` 偶发的 “Claude commands changed between provenance validation and the compaction boundary” 红字不是升级带来的，升级也没有修它（214 次里出现过 1 次，压缩本身是成功的）。
- 两个单测里写死的 0.92.0 改成读 `upstream.json`，以后升级不用再改。

### OAR 现在支持哪些 agent

0.105.0 内置 13 个 runtime：Claude Code、Codex、Pi、Pi Durable（宿主托管的持久会话，实验性）、DeepSeek Harness（经它的私有插件）、Cursor（要自己装 `@cursor/sdk`，不在默认列表里）、Grok、Kimi、OpenCode、Antigravity、CodeBuddy（这五个共用 ACP v1）、Qwen Code、Qoder（自己的 SDK 守护协议）；社区 runtime 一个：Mister Morph。0.92.0 已经是这 13 个，升级没有新增 agent，Pi 的 runtime 两个版本一字不差。这台电脑上装着 claude、codex、pi、grok。嘟嘟现在接了 Claude Code、Codex 和 Pi。

### Pi

- **怎么跑**：`drivers/pi.mjs` 用电脑上装的 `pi`（1.4.0 起的普通版本，OAR 自己的下限），经 OAR 的 `createPiRuntime({ execution: subprocess, command })` 以 RPC 模式一个会话起一个进程；会话是 Pi 自己的会话，终端里 `pi --session <id>` 接着聊（`pi --resume` 也列得出）。OAR 默认的进程内 SDK 没用：它会把 Pi 和用户的扩展装进 DSH 宿主进程，也没法在宿主里杀掉。
- **SDK 为什么还要打包**：OAR 的 Pi runtime 在宿主进程里用 Pi 的 SDK 读模型目录和会话文件，所以 `@earendil-works/pi-coding-agent` 和 `pi-ai` 打进单独的 `providers/oar-pi.mjs`（约 16.5 MB；插件包 4.3 MB 变 7.4 MB），第一次开 Pi 会话或列模型才加载。找可执行文件和读版本不需要它（`oar-runtimes.mjs` 里的 `executableInstallation`），没装 Pi 的电脑永远不加载。
- **找 Pi**：设置里的路径 → PATH → npm 的前缀、Homebrew、Bun、Volta、pnpm、nvm 的各个 Node。版本低于 1.4.0 或不是普通版本，设置页显示 “版本不受支持” 和原因，不等会话失败才发现。
- **模型和思考等级**：模型 id 是 Pi 自己的 `provider/model`，显示名取 Pi 的；思考等级取 Pi 对这个模型给的（off、low、high……）。
- **工具**：Pi 的 read、bash、edit、write、grep、find、ls 镜像成 `pi_<名字>`（DSH 自己的工具叫 bash、read、edit……，同名会冲突），用 DSH 已有的卡片：终端、diff、读文件、搜索；Pi 扩展带来的工具用通用卡片。
- **访问模式**：Pi 没有沙盒和授权。只读 = 去掉 bash、edit、write；别的模式不限制（`workspace-write` 对 Pi 不起限制作用）。
- **步数和 token**：Pi 的一条助手消息后面跟它的工具调用，每个调用一步，最后的回答一步；token 取 OAR 的累计值，按消息取差值只计一次，缓存读写分开记。
- **压缩**：手动 `/compact` 走 OAR 的 `compact()`（Pi 自己压缩）；Pi 上下文快满时自己的自动压缩同样出现在 compact 行；会话太小时 Pi 说 “Nothing to compact (session too small)”，原样显示。
- **没有**：后台任务和子智能体（Pi 没有内置的，OAR 也不暴露；Pi 扩展做的子智能体只是普通工具调用）、授权和提问、单写者检查（终端里同时写同一个 Pi 会话会各写各的，和 Claude 一样要自己当心）、侧栏面板里浏览和载入 Pi 已有的会话（那要像 Claude、Codex 一样读它自己的会话文件，没做）。
- **目标（/goal）**（2026-11-14 修好）：以前在 Claude、ChatGPT、Pi 的会话里都完成不了目标，不是 Pi 带来的。DSH 的目标回合是 `source.kind: 'goal'` 的用户消息，桥只把人写的消息交给 harness（`isPrompt`），这一轮马上以 `HARNESS_NO_PROMPT` 结束；harness 的模型又没有 `update_goal`。现在：目标回合（`round > 0`；第 0 回合是目标附件的那条）和人写的消息一样交给 harness，`input.mjs` 在回合文字后面加一句说明（`GOAL_ROUND_NOTE`）：做完并检查过，就在回复最后单独一行写 `GOAL_COMPLETE`；做不下去，最后一行写 `GOAL_BLOCKED: 原因`。回合结束时桥（`goal.mjs` 的 `goalReportOf`、`reportGoal`）读它的最后几行，对仍然有效、仍是 active 的那个目标调 DSH 的目标服务（`ctx.goals`，`complete` 或 `block`，原因码 `model-reported`），在 DSH 看到智能体空闲、起下一轮之前完成，所以不会多跑一轮；没写标记就留着，下一轮接着做（和 DSH 自己的模型忘了调 `update_goal` 一样，到回合上限 256 或你暂停为止）。暂停会中止正在跑的回合。没有目标服务的 DSH 里这一步什么也不做。这是靠最后几行字约定的，不是结构化的工具调用；要结构化，得把 `get_goal`、`update_goal` 通过 MCP 给 harness。
- **列表跟着开关走**：新建事项、事项详情、右键菜单里的 “智能体” 以前是固定三项，不管供应商开没开；现在只列装好并启用的（`ui/issues/agents.js`，读 `providers/state`，设置里一改就跟着变；事项已有的智能体始终留在列表里）。分配给一个关着的 Pi，事项不会开会话，它的提问处写 “Pi is not available”。定时任务的选项、DSH 的模型目录、办公室本来就跟着开关走。
- **手机**（2026-11-14 修好）：App 里 “智能体” 的选择以前写死三项（Swift 的 `SessionAgent` 枚举和两处 `[claude, codex, deepseek]`），选不了 Pi，也不跟着供应商开关。现在 `SessionAgent` 是开放的（认不出的 id 照样解码，用它自己的名字和首字母显示），新建事项和事项操作里的 “智能体” 列表由 `DuduStore.agentChoices` 按宿主发来的 providers 给出（和桌面一样：开着并找到的 harness + DeepSeek；providers 还没来之前显示 App 认识的全部；事项已有的智能体始终在列）；Pi 的标志用 SwiftUI 画（三色），没有标志的智能体画首字母；定时任务的选择本来就读宿主的选项，自动带上 Pi。宿主一侧：手机接口接受并发出所有 harness 的 id（`HARNESS_IDS`），会话列表里 Pi 的会话带 `agent: "pi"`。`DuduStore` 里 “助手对话只用 DeepSeek 家的模型” 的过滤也不再写死 claude、codex。

### 验证（2026-11-14）

环境：Desktop 自带 CLI（DSH 0.2.2-rc.2）的隔离 web、独立 HOME，真实的 Claude 2.1.323、Codex 0.162.1、Pi 1.4.0，只脚本化模型；没有碰你的 DSH，也没用任何真实账号和额度。

- **单元**：相关 29 个文件 285 项，283 过；1 项失败是原有的（`what the boss said before "done" went away…`，`icon_progress` 迁移，干净的 HEAD 上也失败）。typecheck、lint 过；打包后的插件在仓库外能加载。
- **Pi**（`tests/e2e/pi-provider.e2e.test.ts`，13 项全过）：Pi 被找到、进模型目录、给出模型和思考等级；在设置里关掉 Pi，新建事项的智能体列表、定时任务选项、DSH 的模型目录都去掉 Pi，分配给它的事项不开会话并写 “Pi is not available”，打开后全部回来；分配给 Pi 的事项开 Pi 会话、结束进 “需要你”；read、bash、edit、write 和一个失败的命令（退出码 3）都画出来，文件真的改了，步数 = 工具调用数 + 1，每条消息的 token 只记一次；没有后台任务和子智能体；思考等级到达 Pi 的模型；停止后下一条接着同一个 Pi 会话，DSH 重启后也是；运行中插话被同一回合收下；手动 `/compact` 和 Pi 自己的自动压缩都成功，太小的会话原样说 “Nothing to compact”；模型报错时 Pi 的原话到界面，会话继续；`/goal`：一个目标跑两轮（第一轮没说完成）后被 Pi 的 `GOAL_COMPLETE` 完成且不再多跑，Pi 报 `GOAL_BLOCKED` 后目标进入阻塞并停止，暂停会中止在跑的回合、会话照常接着聊；Claude 和 Codex 各用真实 CLI 验了一遍同样的两轮完成（`.local/verify/e2e-lite/`）。加了目标之后，`claude-stop`、`harness-failures`、`harness-resume` 又整体跑过，全过。
- **OAR 升级对 Claude、Codex 的回归**（0.105.0，与升级前的 0.92.0 对照）：`claude-stop` 3/3、`harness-failures` 9/9（含两家的手动压缩）、`harness-resume` 8/8 全过；旧的 `harness-stats`（步数、token）、`native-queue`（排队、插话）通过。旧的 `native-background-jobs`、`native-subagents`、`provider-model-recovery` 在升级前后一样全失败（测试是 11 月初写的，期望的界面和语义已变，例如现在后台任务期间 DSH 回合保持运行），所以另写了数据层的两个检查，Claude、Codex 各一遍，升级前后都过：后台命令是一个运行中的 DSH 任务、输出能读、DSH 能停它并且进程真的退出；子智能体作为团队成员出现，根会话在子任务期间保持运行，子任务完成，结果在子会话自己的历史里。这两个检查放在 `.local/verify/e2e-lite/`，没进仓库。
- **手机**：`native:build` 通过；Swift 单测 2 项在模拟器上过（认不出的智能体 id 能解码并用自己的名字显示；列表跟着 providers 增减、DeepSeek 始终在、已有的智能体保留、providers 没到之前给全部）；Pi、Claude、ChatGPT、DeepSeek 和一个不认识的智能体的标志画出来看过（`.local/designs/pi-provider-2026-11-14/phone-agent-marks.png`）；宿主的手机接口有一项新单测（Pi 的会话带 `agent: "pi"`）。已装到你的 iPhone，但在真机上点开新建事项的“智能体”看列表这一步没做；而且 Desktop 还是旧插件，手机上要等 Desktop 更新后才会看到 Pi。
- **没测**：Pi 收图片；用 Pi 自己的 OAuth 账号、扩展、技能（隔离 HOME 里没有）；Windows；手机；装进 Desktop 热更新；Pi 的 SDK 载入后宿主进程多占多少内存（没量出可靠数字）。

## 官方 OAR 0.92.0 与适配包验证（2026-11-07）

已将旧的完整 vendor 副本替换为 `@dudu/oar-adapter`、精确固定的官方 0.92.0 依赖和六份兼容补丁。
原包 archive integrity 与锁文件一致；构建额外核对完整源码树、每份补丁的输入与输出以及最终文件清单。
校验失败保留上一次可用产物；没有修改官方安装目录或放宽补丁匹配条件。
独立目录安装适配包后可重建相同校验值并导入 runtime，桌面安装包也已在仓库外导入验证。

手动压缩的合同、调度与完成判断，以及通用 `stopTask` 合同与归一化均改用官方实现。
Claude 继续使用官方单任务停止；Codex 只为已观察到的根会话后台终端使用本地扩展，其余任务交给官方
子线程归属检查。Claude 启动取消、配置回读、后台输出与设置更新、Codex v1 子智能体及恢复归属、
退出信号回收仍保留必要补丁。上游的压缩、单任务控制、进程关闭与后代清理模块保持原样，
退出 hook 适配了新版的待清理后代集合。

升级回归发现，官方压缩失败结果使用通用原因，直接显示会丢失原生提供的具体诊断。主机只对已判定的
原生失败/缺少压缩证据读取根会话的既有诊断，不改官方成败判断，也不覆盖命令身份变化的拒绝原因。
Claude 的帧类型会带子类型（如 `result/success`），因此按原始 native `type` 读取具体错误。
Codex 与 Claude 的失败、取消、并发拒绝、释放后续聊经复跑通过。

相关逻辑、原生配置、真实进程树和桥接关闭测试通过；24 项定向端到端回归经针对性复跑全部通过，
覆盖默认模型/思考等级与权限、三个阶段的停止、两种 harness 的热更新和重启、后台 shell/Monitor、
自然完成、子智能体历史/刷新/停止，以及压缩成功、失败、取消、排队与续聊。
测试使用 Desktop 自带 CLI 的隔离 DSH web、独立 HOME 与真实 Claude/Codex，仅模型服务脚本化。
后台 ticker 改为临时文件写完后原子替换，避免测试读取半份 JSON；原生配置测试先释放 CLI 再删除 HOME。
这两项是测试夹具修正，没有据此增加产品侧处理逻辑。

记录在 `.local/oar-refactor-20261107/` 的 `unit-092.log`、`ownership-092.log`、
`e2e-092.log`、`compaction-final-092.log` 和 `claude-compaction-final-092.log`；
前两次集成记录中的压缩失败诊断断言，已由后续针对性复跑验证关闭。
lint、typecheck 与变更检查通过。未运行全量测试，未安装或热更新正式 Desktop。

## DSH 0.2.2-rc.1 历史接口兼容（2026-11-06）

该版本的 `sessionController` 已移除 `inspect()`，历史读取改由 `ctx.sessionQuery.readSession(id)` 提供。
原接线在 harness 开始一轮前调用旧方法，直接以 `ctx.get(...)?.inspect is not a function` 失败；搜索、导入同步、
原生关联恢复、导入副本修复和嘟嘟自身对话恢复也使用过旧方法。

`host/dsh-session-history.mjs` 统一按能力选择读取接口。2026-11-11 调查内存耗尽后改为优先使用
`sessionQuery.observeSession(id, { projectionMode: 'none', signal })`，共享 DSH 的不可变事件快照并释放观察租约，
省去每个工具步骤两轮全量深拷贝和历史重放。只有缺少观察能力时才用 `sessionQuery.readSession`，再按能力选择旧版
`sessionController.inspect`。返回的头部统一为 `session` / `meta` / `header`，完整保留事件和继承事件数；
不激活会话、不追加事件。读取错误不换另一来源掩盖失败。观察租约在读取失败、取消或迟到完成时也会释放；
旧 `readSession` 不接收 `AbortSignal`，只能由调用侧取消等待。
插件可选注入 `sessionQuery`，端到端测试的探针同步使用同一适配层。

## 宿主退出与插件热更新时的原生进程回收（2026-11-07）

现场的 Claude writer 在旧 DSH 宿主退出后仍存活，父 PID 为 1，管道已经断开；新宿主恢复同一
原生会话时，`openElsewhere` 正确报 `HARNESS_BUSY`，防止两个 writer 同时修改原生记录。
使用同一份 OAR、真实 Claude CLI、独立 HOME 与本地脚本模型复现：修复前 `process.exit()`
会回收 writer，未处理的 SIGTERM 会留下它。现场日志不足以确定旧宿主最终收到的具体信号。

热更新保留的是 DSH 宿主进程与已保存的会话身份/历史；它卸载旧适配器，因此要释放旧原生进程。
后台任务保留只适用于同一个存活的 OAR 会话跨 DSH 轮次复用，不表示跨插件卸载或宿主退出保留
一个失去管道的 writer。这两项行为均继续保留。

- 插件开始卸载即启动 `providers.close()`，不再等手机连接、索引扫描等服务先退出。
  provider 关闭先撤销路由、释放原生 writer，再等待未完成的安装探测/模型刷新。
  重复关闭共用同一份 Promise，仍等待实际原生退出；扫描与原生回收并行，关联存储最后 flush。
- `HarnessBridge` 的普通启动与手动压缩都受插件 lifetime 取消。卸载会等待正在启动的会话；
  晚返回的 handle 被关闭，不会在插件释放后注册成新的 run。
- 本地 OAR `ownership.js` 使用 `signal-exit@4.1.0` 补齐未处理的终止信号，继续使用已有的同步
  进程组/后代回收逻辑，保留宿主原有信号处理与退出状态。适配 0.92.0 后，仅当原生子进程和
  上游捕获的待清理后代均已释放才移除 hook；主进程及其管道先关闭时仍保留后代回收。
  SIGKILL 无法运行进程内清理。没有新增协议驱动、接管其他终端 writer 或移除占用检查。

回归包括真实 OS 进程树在 exit、SIGTERM、SIGINT、SIGHUP 下回收、保留主动处理信号的宿主、
不影响无关进程、热更新后的 hook 释放、阻塞刷新时优先释放 writer、启动期间卸载等待 native exit，
主进程关闭后待清理后代在四种退出路径的回收与最终 hook 释放，以及真实 Claude 的原始隔离复现。
DSH 集成回归使用 Desktop 0.2.2-rc.1 自带 CLI 的隔离 web
与独立 HOME，验证更新/重启时释放后台进程，随后恢复同一原生会话；正常多轮后台任务不受影响。

## 崩溃后恢复与原始事件保留（2026-11-17）

此次现场是 Desktop `0.2.2-rc.3` 的宿主 PID 1381 于 2026-11-17 00:12:12（Asia/Shanghai）
因 V8 JavaScript heap OOM 中止，GC 日志的堆占用约 3.2 GB。之后恢复 Claude 会话时报告旧
writer PID 7204 仍存活。主人手动结束了 7204；它的消失不是旧代码自动回收成功。
内嵌文件预览的侧栏异常是另一个已确认问题，不能据此认定它导致了 OOM。

新的 `crash-recovery.patch` 在 Claude 真正 spawn 后、允许发送原生输入前记录这一次进程
与宿主的身份（PID、父 PID、进程组、启动时间），记录文件权限为 `0600`、目录为 `0700`。
记录失败沿用 OAR 的进程树关闭，并等关闭结束再拒绝启动；正常路径异步读取进程表，不阻塞
宿主事件循环。恢复相同会话前，先确认旧宿主已经消失、旧 writer 的身份没有被 PID 复用，
且 POSIX writer 确实成为 PID 1 下的原有独立进程组；然后使用 OAR 原有进程树清理，并观察到
writer 真正退出才继续。最后仍执行原来的 `openElsewhere`，不移除并发 writer 保护。
仍有宿主的会话、独立 TUI 与无法核验归属的进程都不清理；晚到的关闭回调不删新进程的记录。
恢复核验失败时保留现有 busy 返回，具体原因只记内部诊断。

该机制只覆盖由新版写下归属记录的 Claude 进程，不自动接管升级前的任意遗留进程；
只在恢复对应会话时检查，不新增开机扫描、后台命令重放或消息自动重试。
正常卸载和退出仍走原来的 OAR 生命周期，崩溃后恢复补上退出 hook 无法执行时的边界。

另一个确定的风险是长期驻留的 OAR 会话未设置 `retainedBytes`，上游默认保留全部原始记录。
现在所有 harness 会话使用官方的 8 MiB 原始载荷保留预算；实时观察器先收到完整内容，之后才
精简旧记录的 native、工具输入与输出载荷，保留文本、顺序、用量及游标。DSH 的可见历史继续
正常保存，未压缩聊天记录或截断实时输出。该预算不是宿主总内存上限，最新一帧及保留文本仍可能
超出预算；现有堆栈没有证明这条路径是此次 OOM 的唯一来源。

## 每个 harness 自己的环境变量（2026-11-23）

所有者：“叫配置环境变量，每个 agent 可以配置自己的环境变量”（例如只让 Gemini/Antigravity 走代理），选了
`.local/designs/providers-env-2026-11-23` 的方案 A：设置 > 供应商，点一行的铅笔，在可执行文件路径下面一个文本框，一行一个
`NAME=value`（空行和 `#` 行不算，去掉行首 `export ` 和值两边的一对引号；别的写法整组拒收，`Line N is not NAME=value.`）。
存在 `providers.json` 的 `env`（0600），整组替换；`providers/save` 也收对象，嘟嘟经 `dudu_execute` 用同一个处理。
变量在进程启动时给（`createOarProvider().create({ env })`，在 dudu 自己为会话设的变量之前），读取原生会话和额度的进程也带上。
进程常驻之后，`startOarRun` 发现变量变了：进程空闲就关掉、按新变量起一个新进程并 `resume` 原会话；还在工作的照用旧变量接这一轮，
空下来后的下一轮再换。所以保存后不必重启，下一条消息就生效。

## 模型列表不让菜单等（2026-11-24）

所有者的手机上 `catalog.get` 有时要 24 秒。原因：DSH 的模型目录（`session/modelCatalog`）同时问每个供应商、等最慢的那个；
Antigravity 没配代理时连不上 Google，列模型要等约 23 秒才失败（DSH 进程里没有代理变量，要在设置 > 供应商里给它配）；
以前插件的列表缓存过期后，第一个来问的人要等重新读完，读失败的只缓存 30 秒，所以每隔 30 秒再来问又等一次。
用 DSH 的做法重做（`createOarProvider().create()` 里的 `load`，`host/providers/oar.mjs`；2026-11-27 起“过期后被问就重读”改了，见本节末尾）：读到的列表（当时 5 分钟）过期后**立即照旧返回**，
同时在后台重读，同一时间只读一次；只有从没读到过时第一次问才等，最多 `FIRST_WAIT_MS`（3 秒），之后用插件自己的备用列表，
这期间再问不再等；读不出来的保留上次读到的（没有就备用的），`RETRY_MS`（1 分钟）后才再读；保存设置（`refreshModels`）后旧的读取结果作废。
插件启动登记一个 harness 时和保存它的设置后，马上在后台读一次（`warmModels`），第一个菜单不用等。
实测（真的 Antigravity，不带代理）：第一次问 3.0 秒，之后每次 0 到 1 毫秒；原来每次要 24 到 33 秒。`tests/oar-model-listing.test.ts` 四条（假时钟，几毫秒）。

**漏了一步（2026-11-24 晚，所有者：“agy 为什么选择不了模型了”）：** DSH 的前端拿到第一份模型目录就一直用，直到重连，或收到 `llm/models-updated`
（`llm/adapters-updated` 同理；DSH 自己的 DeepSeek 列表读完变了就发这个事件）。agy 1.5.16（今天 16:07 更新）列一次模型要约 11 秒，超过 `FIRST_WAIT_MS`，
第一次回答的就是备用列表，真列表读完后没人通知：菜单停在 “Default”，会话原来的模型成了“请选择模型”，发消息报 `session/model-unavailable`。
现在读完的列表和上一次给 DSH 的（`listModels` 返回的）不一样，就发一次 `llm/models-updated`（`create({ modelsChanged })`，登记 harness 时接到 `ctx.emit`）；
一样的不发，还没给过 DSH 的也不发。上一次给过什么，在返回的那一刻就记下（`load({ toDsh })`），不在返回之后：否则紧接着读完的结果会和旧的比。
`tests/oar-model-listing.test.ts` 加两条。真 DSH（0.2.2-rc.5）里验证过：插件发这个事件，页面收到并重新请求 `session/modelCatalog`；不发就不请求。

**读一次列表在 Antigravity 自己的目录里留一个空会话（2026-11-27）：** `~/.gemini/antigravity-cli/conversations` 里 749 个会话库只有 4 个有内容，其余是空的：读 Antigravity 的模型要先 `session/new`
（OAR `antigravity/list-models.js`：模型只在那条回复里），agy 在 `session/new` 时就建好会话库和 `brain/<id>` 目录，`session/close` 只是断开，不会删；4 天攒了约 745 个（约 410 MB，另有每次启动的日志）。
谁在频繁地读：采集器每 5 分钟跑一次（`issues.db` 的 `collect_runs.started_at` 全在第 11 秒，和 agy 日志里每次启动的时间一一对上；自 11-26 起 324 次 agy 启动里 263 次在某次收集器开始后 4 秒内），
每次开头 `pickModel(await modelCatalog())`；DSH 的 `buildModelCatalog` 每次向**每个**供应商要列表（`dsh-llm` 不缓存），而我们的列表当时 5 分钟过期就重读，所以每跑两次左右就把所有 harness 重读一遍——
收集器自己跑在 `deepseek-flash` 上，和 agy 无关，牵连只来自这一句“问目录”。别的供应商读法不开会话：Claude 是 `list_models` 控制请求，Codex 是 `model/list`，Pi 是 `--list-models`，Grok 是专用的
`_x.ai/models/list`，OpenCode 是 `opencode models`，Factory、Qwen、Qoder 读各自的配置（OAR 0.120.0 的 `list-models.js`；本机 Claude、Codex、Pi 今天没有新增会话）；Kimi、CodeBuddy、Devin 和 Antigravity
一样靠 `session/new`，没有装过，没有验证过它们留不留会话。

**所有者的要求（2026-11-27）和做法：**
1. **问列表不再启动 harness，列表一直缓存**（“选了 Claude，查模型列表不该去问 agy、Codex”；“能一直缓存，只有人手动才再更新”）。读到的列表**存在磁盘上**（`~/.dsh/dudu/model-lists.json`，`host/providers/model-cache.mjs`，
   每个供应商一条：版本、路径、`agy models` 标记、列表），重启后第一次问就直接用，不论多旧；**问**、插件启动、会话启动都不触发读取。读取只在这几种时候发生：这个 harness 从没读到过（之后读不出来的按 1、2、4……分钟
   重试，最多 1 小时）、它更新了（版本或路径和读取时的不一样：`providers/index.mjs` 的 `refreshNow` 把版本变了也当作换了一个，重新登记）、有人让它重读（设置 > 供应商的“检测”、改了设置：`refreshModels`；
   没有标记的 harness 此时完整重读，agy 先比标记）。没有到期时间。代价：供应商在服务端新增的模型，要等点“检测”或它升级才出现。
   “打开模型列表时再更新”做不到：DSH 桌面端的选择器打开时不通知插件（`ModelCatalogDirectory.load()` 每个 Host 代只取一次目录，之后用自己缓存的），iPhone 每次连上就取一次目录（`loadInitialData`），不是只在打开模型列表时，
   所以桌面端的手动入口就是“检测”。DSH 自己的选择器本来就不重复问；会问所有供应商的是 DSH 第一次取目录、手机的 `catalog.get`、DSH 的其他内部调用和我们自己的查询，现在它们得到的都是已存的列表。
2. **读取不留会话**：九个通用 harness 的读取在专用文件夹 `~/.dsh/dudu/model-listing` 里进行（不再用家目录），读完（agy 进程已退出）按 `listingCleanup` 清理：Antigravity 的是
   `host/providers/listing-leftovers.mjs` 的 `removeAntigravityListings`，只处理**这次读取开始之后**写过的会话库（不逐个打开旧库），且要同时满足：库里没有任何步骤、库的元数据里记着工作目录就是那个专用文件夹、
   `brain/<id>` 里只有空文件夹；删 `<id>.db`、`-wal`、`-shm` 和那个空 `brain` 目录；一次最多 20 个；读不懂就不删；agy 自己的索引 `conversation_summaries.db` 不动（agy 每次启动按目录对账）。
   在真实库的副本上试过：问别的目录删 0 个，时间窗在未来删 0 个，有步骤的和 `brain` 里有文件的都保留。Kimi、CodeBuddy、Devin 没有清理（没有装，不知道它们的存储）。
3. **嘟嘟自己的查询只问 DeepSeek 那几家**：`duduCatalog(ctx)`（`assistant/dispatch/dsh-llm.mjs`）按路由问（`ctx.llm.listProviders/listModels/resolveModelInfo`，harness 不问），形状和 DSH 的目录一样，
   用在嘟嘟的对话、定时任务、一次性的模型调用和收集器的兜底；旧版 DSH 不能按路由问时退回它的目录并去掉 harness。`listProviders` 等三个方法在最低支持的 `0.2.1-alpha.3` 和 `0.2.1-rc.5` 的 `dsh-llm` 里都有。
   **收集器不问任何目录**：用设置 > 常规里“嘟嘟 · 默认”存的模型（`createSourceCollector` 的 `model`），没存才从 DeepSeek 路由里选。手机、会话操作和事项指派要给人选所有供应商，仍用 DSH 的整个目录。
4. **agy 的模型目录没变就不开会话**（所有者让试 `agy models`，2026-11-27）：`agy models` 是 agy 自带的命令，不走 ACP，**不建会话**（在真实库上跑过：会话数不变），约 3.5 秒，输出逐字节稳定，
   一行一个“模型加推理等级”（`gemini-4-neon-high<TAB>Gemini 4 Neon (High)`，本机 27 行，对应 ACP 读到的 11 个模型）。它给不出 DSH 要的结构（`gpt-oss-120b-medium` 是一个名字以等级结尾的模型，不是 `gpt-oss-120b` 加 medium；
   默认模型和默认等级也不在里面），所以**不解析它，只拿它的哈希当“标记”**（`drivers/antigravity-models.mjs` 的 `antigravityModelsMark`）：读取前先跑 `agy models`，标记和 agy 版本都和上次完整读取时一样，就直接用磁盘上存的
   那份列表（`~/.dsh/dudu/model-lists.json`，`host/providers/model-cache.mjs`），不开 ACP 会话；不一样、没存过、agy 说不出（没登录、没网、设了自己的 `GEMINI_HOME`：`agy models` 不能指定 gemini 目录，会答成另一个账号、
   输出的行不是 `id<TAB>名字`）就照旧完整读，读完清理，再存。`createOarProvider` 的 `modelsMark`、`create({ modelCache })`。真实 agy 上走通过：第一次读 11 个模型 11 秒，会话数不变（开了又清掉），存了标记；
   模拟重启后同一标记、同一版本，6.5 秒（只是 `agy models`）读到同样的 11 个，没有再启动 agy 的 ACP 进程。
测试：`tests/oar-model-listing.test.ts`（13）、`tests/universal-driver.test.ts` 一条、`tests/listing-leftovers.test.ts`（3）、`tests/dudu-catalog.test.ts`（2）、`tests/assistant-collect-session.test.ts` 一条、`tests/model-cache.test.ts`（2）、
`tests/antigravity-models-mark.test.ts`（2），旧代码下相关的都红。
**Devin**（所有者让装来验证，2026-11-27）：用官方安装脚本装了 3000.15.14（`~/.local/bin/devin`）。OAR 读它的模型也是 `session/new`（`devin/list-models.js`）；在隔离的家目录里没登录时它 1.3 秒返回“未登录”
（`unauthenticated`），`sessions.db` 的 `sessions` 表是空的，没有留会话（只有锁文件、日志和配置）。**登录后会不会留会话没验证**（要所有者自己 `devin auth login`）；所以 Devin 没有清理，只有“问不触发读取”和专用文件夹
（它的会话库记着工作目录，将来可以按同样的办法清）。Kimi、CodeBuddy 同样没有装、没有验证。
没做的：没在真实 DSH 里试过；已经留下的 744 个空会话（工作目录是家目录，不在专用文件夹里）插件不会动，清理脚本 `.local/recovered/clean-agy-probe-conversations.mjs` 要所有者说了才跑。

**Kimi 和 CodeBuddy 的模型探测（2026-11-30）**。`packages/oar-adapter/patches/model-listing-sessions.patch` 只改模型列表入口。
Kimi 在 ACP 初始化时声明支持 `session/delete` 才开探测会话，读完用这个会话的 ID 删除。缺少该能力时用已有模型缓存或默认模型。
CodeBuddy 给探测进程传 `--no-session-persistence`。在隔离目录用官方 CLI 和本地模型配置验证过，Kimi 2.8.1 读完后重启只列出原来的会话，
CodeBuddy 2.178.1 取到模型且没有写会话文件，普通会话仍写入历史。

## harness 进程、后台任务和深度睡眠（2026-11-05，进程常驻 2026-11-23）

一个会话的原生进程从第一轮起一直保留，轮与轮之间不关（2026-11-23 所有者：“在进行中的会话应该是
一直保持的才对，只有进入深度睡眠的会话才会关闭会话进程”）。`HarnessBridge.begin` 把上一轮仍然
存活的进程交给下一轮（`OarResident.alive`），下一轮直接在同一个 OAR 会话里发起；只有第一轮、进程
已自行退出，或启动设置变了而原生又不能就地更新且进程空闲时，才按记下的原生会话 id `resume` 起
一个新进程。关进程的只有深度睡眠（`bridge.release`）、事项改成已完成或已取消（会话收起的同一刻，
`assign.mjs` `closeFor`；仍在工作的会话不收起也不关）、对话列表右键菜单的“重启会话”（`sessions/restart`，同一个
`assignment.restartSession` 也是嘟嘟的操作；工作中的不动，`no_op`）、关闭插件或退出 DSH、原生进程自己退出。
有实际运行的原生子智能体或后台任务时，根智能体的第一段回答不结束 DSH 这一轮；`oar-resident.mjs`
在同一个进程里继续接收原生完成通知和后续回答。
回复一完成就提交为 `assistant/message`，桌面和手机随即可以加载 Markdown 图片。DSH 在提交后通过
`agent/turn-stopping` 等待原生续答或下一步输入。原生续答到来时进入 DSH 的下一步，沿用同一个进程和订阅。

后台等待期间的新输入通过 OAR 的 `deliver()` 投递，由它处理原生根智能体空闲与继续工作的竞态，
保留原来的输入 ID、图片和投递回执，不重新启动后台命令。显式停止后仍有后台任务的保留会话，
也继续通过 `deliver()` 接收下一轮。
订阅使用带原生会话 ID 的记录游标，沿用用量基线，不回放上一轮文字，也不重复累计 token。

`jobs.mjs` 把实际观察到的原生后台任务登记到 DSH 的 `ctx.jobs`。任务名称、存活、完成和失败沿用
原生事实；DSH 提供既有的任务列表、有界输出和单独停止控件。Claude 使用 OAR 的原生任务事件与
`get_task_output`，停止走 `stop_task`；当前 Claude 2.1.318 把 `Monitor` 也报告为 `local_bash`，
展示其原生描述。Codex 使用 `thread/backgroundTerminals/list`、原生输出增量和完成事件，
停止走 `thread/backgroundTerminals/terminate`。停止确认与终端消失都发生后才记为 stopped，
不把主动停止返回的非零退出码当成自然失败。原生 CLI 继续拥有通知；观察器等待结算，避免 DSH
另行发送一条重复的完成提示、再触发一次模型请求。

**Antigravity 的后台命令（2026-12-29）：** 主人的一个会话卡了 8 小时：agy 把 `next dev` 放到后台后 2 分钟就写完了回答，但它要等进程结束才结束那次工具调用，
服务器永远不结束，DSH 停在这一步，后面的回答和主人发的消息都出不来。现在命令一转入后台，这次调用就结束（`UniversalNormalizer.backgroundResult`，和 Codex 一样），输出和结局归后台任务；
回合结束时才发现的后台命令也一样处理（`OarNormalizer` 的 `#yielded`）。停止单个命令：agy 1.6.4 的 ACP 只能取消整个回合，所以由 `drivers/antigravity-commands.mjs` 结束它的进程：
在这个会话的 agy 进程下面，按独立进程组、开始时间和命令里的词认出那一个，先 SIGTERM，2 秒后还在的再 SIGKILL；认不出或有两个一样像的就拒绝，不猜。Windows 没有进程组，不能停止单个命令，手机会提示失败。
真实 agy 1.6.4 验证：两个命令同一秒启动，只停掉选中的那个，回答照常出来，期间发的消息正常送达。

最后一个后台任务结束后，沿用 5 秒空闲宽限等待原生续答启动（`OarResident.working` 在这段时间仍为
真，深度睡眠和压缩不碰它），收到原生活动后取消计时，直到真实续答结束；没有续答时这一轮结束，
进程留给下一轮。新输入被拒收或在启动阶段取消，不连带关闭进程或之前仍在运行的后台任务。
模型和思考等级可通过原生控制更新；Claude 的启动目录、权限模式和启动时工具排除规则变化时，空闲的
进程关掉后按新设置重新启动，仍有后台任务的拒绝复用、保留任务，待任务停止后再按新设置启动，
不声称在旧权限下应用了新权限。后台任务仍依赖原生 CLI 进程；关闭插件、退出 DSH 或原生进程退出
会收尾其任务记录，不将它们声明为可以跨进程恢复的守护进程。

**手机发来的消息怎样进 DSH**（2026-11-28，`native-submit-mode.mjs`）：DSH 的 `session/prompt` 有两种方式，`queue`（等这一轮结束）
和 `steer`（下一步就收下）。手机以前对每条消息都用 `queue`；DSH 自己的输入框对不在运行的会话用 `queue`（就是普通发送，马上开始），
对在运行的会话按所有者在设置里选的（`ui-conversation` 的 `busyEnter`，默认 `queue`）。后台任务期间 DSH 这一轮被保持，会话对 DSH 是“运行中”，
手机的 `queue` 消息当时要等后台命令结束才发（所有者的电脑设为 `steer`，没有这个问题；`queue` 现在也不等了，见下一段）。现在手机用同一条规则：会话在运行（`agents.get(id).status`）
且设置是 `steer` 时发 `steer`，其余照旧 `queue`；`steer` 进来后，DSH 结束等待并在下一步收下。设置经 DSH 的 `settings` 服务读，读不到
（旧 DSH、没有这一项）就是 `queue`，和以前一样。只管手机的 `session.send`：定时任务、收集和转发给事项会话的消息不是所有者在输入框里打的，仍是 `queue`。

**只剩后台命令时，排队的消息不再等**（0.7.2，2026-12-29）：`queue` 的消息等的是这一轮结束，而后台的服务器永远不结束，电脑默认的回车、手机、定时任务、
收集和转发的消息就都停在排队里，要点 ↑ 或停止才发。现在只剩后台命令时，有消息排队，这一轮就正常结束（`waitForBackground` 调 `endAnswered`），DSH 自己按顺序把它们一条一轮地开下去，
进程和里面的后台命令留给下一轮，和停止之后再发消息走的是同一条路。没有改成像 ↑ 那样插进当前这一轮：下一轮才会用上换过的模型和智能体，每条消息也仍是自己的一轮。
供应商还在回答、有插入的消息还没等到回答时不结束，否则那个回答会丢。没有后台命令的普通排队照旧。后台子智能体也一样，它之后的汇报照常显示（Claude 2.1.358 实测）。

`HarnessBridge` 每个会话保留最近一轮的 `HarnessRun`（工具结果每个最多 256 KB、活动记录、团队观察），
直到下一轮开始才换掉。深度睡眠（2026-11-15：会话空闲 30 分钟或未读 1 小时，且真实轮次已结束，见 `docs/session-status.md`）
调用 `bridge.release(sessionId)`：关掉已经结束且没有原生后台任务的一轮的进程，在跑的、后台工作中、
正在手动压缩的会话不碰。关掉深度睡眠设置时，进程留到退出 DSH。`createProviders().release(sessionId)` 对所有已注册 harness
调用同一入口。DSH 0.3.0-rc.2 的桌面客户端打开历史时会通过 `session/follow` 请求 `activate: true`，
由宿主的会话控制器恢复 Agent。插件只能通过自己创建或恢复 Agent 时拿到的 `AgentHandle.dispose()` 释放该实例。
宿主控制器创建的 Agent 和完整历史仍由宿主管理，关闭执行进程不会卸载它们。

不属于事项的会话（你自己在 DSH 里开的 Claude、Codex 等对话）原先不在深度睡眠里，进程（每个 130 到 400 MB，外加一个约 20 到
30 MB 的辅助进程）留到退出 DSH，开得越多占得越多（2026-11-27 所有者：「做吧」）。现在它们按同样的时间放手：`createProviders().heldRuns()`
列出已结束一轮的运行和结束的时刻，`createDeepSleep` 对其中不属于事项的会话（事项的仍由事项自己判定）每分钟看一次：状态标记是空闲就等 30 分钟，
是未读就等 1 小时，处理中（在跑、等你回答）不放；等待从那一轮结束算起，标记变了（读了回答，未读变空闲）或又结束了一轮就重新计时。
事项和普通会话都在满足休眠条件后尝试释放。若关闭失败且仍有执行记录，等待 10、20、40、80、120 秒依次重试，
从首次尝试起超过 5 分钟就不再发起重试。每次都重新检查休眠条件，唤醒或关闭深度睡眠会取消重试。
释放不会改变未读或工作流状态，只放掉进程和这一轮留下的记录，
下一条消息按记下的原生会话 id 恢复，只是第一条回复慢几秒。设置里的“深度睡眠”开关同时管事项和这些会话。

2026-11-14 补充：`hasActiveWork(sessionId)` 将真实运行、保留的原生后台任务和手动压缩直接交给
休眠判定，避免前台已经空闲时把后台工作显示成休眠。历史提问与现场存活分开记录；确认没有现场
工作的旧问题不再阻止已空闲事项休眠。`release` 的进程保护条件沿用原逻辑，不接管或停止独立终端。

事项会话弹窗标题后的团队、子智能体和后台任务入口，直接挂载宿主 `conversation.session.header.actions`
中的 `agent-team`、`subagent-catalog` 和 `job-list`，保留其组件、服务、语言和交互。弹层跟随弹窗层级；Escape
先关闭已展开的原生面板，保留会话弹窗。子智能体沿用宿主提供的完整地址和模式打开，
随后关闭弹窗，避免挡住目标子会话。

针对性验证使用 Desktop 随附 CLI、真实 Claude/Codex 和隔离 DSH，只脚本化模型服务。
5 项后台任务端到端通过：两种 shell 在回复结束和下一轮后仍是同一个 PID，调整思考等级对保留进程
实际生效，弹窗中的任务列表可读输出并停止原进程；Claude Monitor 跨轮次存活并能单独停止；
两种 shell 自然结束都显示 completed 并保留最后输出，没有新增 DSH 完成提示或重复模型轮次。
结果在 `.local/native-jobs-e2e-final.log`。团队弹窗及两种子智能体停止的 3 项回归通过
（`.local/native-jobs-team-final.log`），复制命令、原生模型菜单、展开、草稿保留、点外关闭
和焦点的 3 项弹窗回归通过（`.local/native-jobs-modal-regression.log`）。
10 项生命周期逻辑回归通过，包含拒收新输入时保留后台工作、最终输出读完后才释放进程和用量不重计。
已检查浅色、深色窄窗口的真实截图；lint、typecheck、打包和相关文件的差异检查通过。
未运行全量测试，未热更新正式 Desktop，未改动或安装 iPhone。

2026-11-12 修正弹窗过滤名单遗漏 `subagent-catalog` 的问题。「智能体团队」与子智能体目录
是宿主的两个独立入口，不能互相代替。本次只运行了客户端构建契约回归（验证原生组件注册、
注入与语言保留、原始子会话地址转交和弹窗关闭）、lint、typecheck 与客户端构建；
未运行真实 DSH 或浏览器场景，未热更新 Desktop。实际弹层层级、Escape 和子会话跳转仍待实测；
前面的端到端记录不作为本次修改的运行验证。

2026-11-10 后台通知修正：HOU-20 的原生 shell 在完成时已产生通知，但旧逻辑只为子智能体延后
DSH 的结束边界，shell 完成后会在原生续答启动前释放进程。现在实际后台任务也参与同一等待，
DSH 在任务运行期间保持运行状态，任务结算与模型续答使用同一原生进程和事件订阅。
针对性单元回归覆盖 shell/Monitor 的等待与续答、等待期间的消息投递、显式停止、原生退出和最终
输出读取；用虚拟时钟检查宽限边界与慢速续答。本次未运行真实 Claude、DSH 或浏览器场景，
上面的 2026-11-05 端到端记录是旧版本的历史验证，不能作为本次通知修复的端到端证据。

同日修正 Codex 首个后台任务发现过晚的问题：原先只有已知后台任务才启动 750ms 查询，首个任务
往往到根回合结束时才被发现，随即结算成界面上的「已取消 0 秒」。现在根会话的
`commandExecution` 开始时就启动同一观察器，通过 OAR 的 `backgroundTasks()` 读取实际终端；
命令本身不产生任务记录。工具交回控制权时再读一次快照，覆盖在首次定时查询前就转入后台的情况。
命令和实际后台任务均结束、原生退出或关闭观察器时停止定期查询；子智能体和其他会话的命令不
启动根会话的查询。新增三项虚拟时钟回归覆盖提前发现、真实完成/停止状态、查询收尾和快速交回
控制权的边界。本次没有运行真实 DSH 或浏览器场景，也没有验证原生自动唤醒模型的行为。

2026-11-11 前台状态修正：DUD-5 的 `sleep 60` 在约 1 秒后已经返回原生后台终端，
但 app-server 的 `commandExecution` 完成事件要到进程退出才到来。旧映射因此一直等待镜像工具，
堵住后面的回答，并在根回合结束后丢弃迟到的工具完成，最终错误地显示工具未完成。
现在只在 OAR 确认实际后台终端且关联到该工具调用时，返回一次交回控制权的镜像结果，
保留已收到的输出和原生 process ID，不提供退出码或声明进程成功。其后的输出、完成、失败和停止
仍由同一个 DSH Job 展示，迟到的进程完成不会重复返回工具结果。

保留 DSH 回合以接收后台通知，与前台是否正在执行分开观察：实际原生根回合完成后才进入后台等待；
根回合开始、文字、推理、工具或压缩等真实活动恢复前台状态，子智能体和后台输出不能恢复它。
`providers/foreground` 通过现有已认证的插件 HTTP 路由，按会话长轮询这项临时状态，不写入会话或
事项，不增加模型请求。客户端复用公开 `conversation.composer.bar` 的宿主组件及其注入、语言和
子控件，观察该会话的原生前台。只在原生根回合已经完成、实际后台工作仍在运行时，隐藏同一
`data-conversation-session` 区域里的 `data-chat-running` 提示。使用宿主隐藏等待行相同的
`visibility:hidden; opacity:0`，保留原有行高；恢复真实前台活动、切换会话、结束运行或卸载组件后
不再隐藏。空输入框同时沿用宿主空闲时的发送按钮；有文字、附件、排队消息、发送中的输入或
模型阻挡时仍把真实运行状态交给原组件，发送模式、键盘和文件上传门禁保持原逻辑。任务列表和
服务端真实运行状态继续由 DSH 管理，其他供应商不变。
观察当前运行的 `modelSelection.lastUsed`，仅在它不存在时读取 `next`；下轮预选模型不能停止当前运行的观察。
这里没有新增界面文案。

2026-11-17：HOU-24 的 Claude 原生记录在 02:04:39（Asia/Shanghai）以 `end_turn` 结束前台，
后台计时器 `bty67pqfe` 在 02:14:33 结束并触发原生续答；DSH 仍在同一个第 15 轮。原来的客户端
观察只隐藏等待提示，空输入框的停止按钮仍读取整轮 `running`，因此会误示前台占用。本次补齐
上述空输入框的局部展示，不结束后台任务或伪造服务端回合完成。宿主组件所拥有的子槽使用与
团队入口相同的私有镜像绑定，保留权限、模型、附件及统计控件；不重新声明原有子槽。
针对性单元检查覆盖宿主注入与子槽保留、原始会话状态不变、发送模式透传、待发送/附件/排队
边界及切换会话后旧回复隔离。未热更新正式 Desktop，也未运行浏览器、真实 DSH 或界面验证；
运行后的按钮表现仍待授权检查。

2026-11-12 后台等待中的新输入修正：首次检查时，INF-8 在 11:19:41、11:49:22（Asia/Shanghai）
接收的两条用户消息均只留下 `agent/inbox/spliced` 的 `next-step` 插入，没有对应的 `user/message`
或原生投递回执；Claude transcript 最后写入时间仍为 10:33:10。适配器为了等待原生后台通知，一并扣住了最后一个
工具无关步骤的结束信号，DSH 却只能在该步骤返回后接纳 `next-step` 输入，形成互相等待。
现在在原生根回合已结束、且确有 `next-step` 待接纳时，只释放当前步骤的结束边界，继续保留
原生进程及后台通知流。DSH 自己取出、持久化新输入后，原有适配路径再通过 OAR `deliver()` 投递；
不旁路认领收件箱，不重新启动监控，也不改变 `next-turn` 排队行为。输入先于根回合结束到达的
情况使用相同边界。针对性单元回归覆盖两种到达顺序、两条待接纳消息各投递一次，以及原进程和
后台任务继续存活。本次没有运行真实 DSH、模型或浏览器场景，未热更新正式 Desktop。
调查期间，正式日志在 12:01:41 记录用户停止，12:01:44 新一轮将原来的两条输入与新输入一起接纳，
12:01:45 原生 transcript 确认收到三条合并的消息；运行构建未变。这是原步骤被停止后的恢复，
不是本次源码修复已经在正式环境生效。证据保存在 `.local/desktop-input-2026-11-12/incident.json`。

前一版 `conversation.chat.flow` 包装并没有生效（主人 2026-11-11 的实际后台任务复查）：
DSH 的入口只会给声明了 `children` 的组件绑定 `renderSlot`，普通 `entry.options` 不包含子槽声明。
包装组件直接调用宿主消息流，却没有宿主的 `conversation.chat.node` 子槽接口，消息节点渲染会报错，
DSH 的错误边界放弃该入口后又使用原组件。把子槽声明再复制注册也不可行，宿主禁止重复声明已有子槽。
现在保留原消息流及其子槽所有权，不再替换它。原生记录确认这次 `sleep 60` 的根回合在
2026-11-11 04:03:36 +0800 已结束，命令在 04:04:30 才结束，二者是不同状态。

本次针对性单元回归覆盖原生交回工具结果、真实前台与后台边界、子会话隔离、原生续答恢复、
长轮询取消及关闭，并保留后台通知、消息投递和进程释放的相关检查。没有运行真实 DSH、模型、
浏览器场景或界面视觉验证；原生自动唤醒行为仍需要一次明确授权的实际后台任务检查。
针对主人随后发现的显示遗漏，新增一项廉价客户端契约回归，覆盖会话内观察、下轮模型预选、
背景等待、实际续答以及切换会话后的过期响应隔离；连同前台状态相关 3 项单测均通过。
客户端独立构建、lint、typecheck 和桌面打包通过。本轮没有自行再运行真实任务、浏览器或端到端场景，
尚未热更新当前 DSH，修复后的实际显示仍待更新后复查。

## 会话统计中的输出速度（2026-11-05）

Claude/Codex 的原生 turn 用量和 DSH 的消息回放计时不是同一个测量范围。原生最终回答带回整轮用量，
DSH 却把它当作最后一步的输出，并用首个回放片段到消息落盘的间隔计算速度。主人截图中的 `15548 tok/s`
由此产生；真实日志中一条最终回答带着 23,540 个输出 token，回放只有 88ms。轮数、步数和用量继续按原记录展示，
不将这些回放间隔当成模型的生成速度，也不为旧日志估算一个替代速度。

- `providers/stats.mjs` 注册独立的 `duduHarnessTiming` 持久投影，按 DSH 自己的步骤边界、首 token、
  重试和重复消息规则，累计 Claude/Codex 的无效速度样本。不改 DSH 的事件、原生用量或宿主的统计投影。
- `ui/lib/harness-stats.js` 通过公开的 slot shadowing 包装宿主统计组件，只修正它读取的 `sessionStats`
  中的 `decodeMs` / `decodeTokens`。兼容旧版 `stats` 与新版 `activity` 槽；用量控件、弹窗、文案、
  主题和显示偏好仍由 DSH 自己提供。混合供应商历史中，DSH 直接调用模型时测得的速度继续保留。
- 手机读取整会话统计时使用同一投影扣除规则；逐轮统计也不把 harness 回放算成生成速度，仍保留 token 用量。
  新投影会从已有日志重建，因此修正涵盖历史会话，无需重写会话文件。

针对性验证：Desktop 随附 CLI 和本机独立 CLI 各通过一项隔离真实 DSH 端到端，覆盖两种 harness、
DSH 自身的实测速度、完整会话、刷新重开、事项会话弹窗及精确 token 用量；3 项投影逻辑和 1 项手机统计
重建回归通过。只读复算主人报告的原会话日志，所有无效速度样本均被排除，其他统计值未变；
数值记录在 `.local/harness-stats-nov05/actual-session-check.json`。lint 和 typecheck 通过，
未运行全量测试，未更新正式 Desktop，也未安装 iPhone。

## 启动失败后的输入恢复（2026-11-04）

DSH 写入用户消息与 harness 接收输入是两个不同的边界。此前原生启动或恢复在初始化阶段失败，
DSH 历史里虽然仍有完整指令，下一轮适配器只取最新 `turn/start` 后的消息；若 boss 接着发“继续”，
原生 Claude/Codex 就只收到“继续”。这项修复发生在 Desktop 的供应商接线，不需要重新安装 iPhone。

- 在读取附件和启动 OAR 前，先调用宿主的 `sessions.flush()` 持久化本轮输入，再保存 `preparing`。
  真正调用 OAR `prompt` / `steer` 前，先持久化 `submitting`；原生确认接收后写 `accepted` 及原生会话 ID。
  初始化、项目目录或附件准备失败，以及明确的原生拒收，留下确定未提交的记录。传输异常或提交中断保持不确定，
  不把“没有回答”当成“没有执行”。
- 记录放在插件数据目录的 `input-delivery/<sha256>.json`，按供应商和 DSH 会话隔离，每次尝试只保留最新阶段，
  只存消息 ID、回合、阶段和原生身份，不复制指令或图片。目录权限为 `0700`，文件为 `0600`；
  同一会话的写入串行，临时文件同步后原子替换，再同步目录；写失败不更新内存中的持久阶段。
- 不向 DSH 日志写自定义事件。DSH 的会话事件词汇是封闭的；公共 `Session.append()` 不提供事件 envelope 的
  `ignorable` 标记，自定义类型会使重启后的日志读取失败。私有记录只在适配器分析时与所属原回合合并，
  不进入宿主日志、聊天 UI 或模型输入。
- boss 下一次明确发送消息时，按原顺序合并此前确定未提交的输入和最新消息，附件仍经原有读取与验证。
  连续启动失败、DSH 重启不丢这份关联；提交成功后不再次补发，也不伪造新的 boss 留言。没有定时或后台重试。
- 明确停止放弃待恢复输入。已确认接收、不确定是否送达、跨供应商和已有后续工作隔开的历史指令不自动补发。
  原生接收后模型报错、尚无第一条助手消息时，恢复和手动压缩仍能使用已保存的原生 ID。
  原生后来报告 `input_dropped` 仍明确结束为失败；目前不因此把已经确认接收的记录重新变为可自动补发。
- 旧日志只在供应商明确、没有模型或工具工作、并以启动前的 `HARNESS_UNAVAILABLE` / `HARNESS_BAD_CWD`
  结束时恢复。其他历史错误不推断输入是否送达。已经发生过后续执行的旧事故不修改正式日志，也不突然重放旧任务；
  boss 可以从 DSH 历史取回原文后明确重发。

针对性验证：本次输入恢复、持久阶段、OAR 提交和适配器边界的 34 项逻辑测试通过。Desktop 随附 CLI 的隔离真实
DSH 与本机真实 Claude/Codex 中，4 项端到端通过，只替换模型服务：两种供应商各自验证完整指令加图片连续
启动失败两次、重启 DSH、从原生聊天框发送“继续”、原会话收到完整内容且后续不重复；另外各自验证原生接收后
模型失败、重启后仍使用原生 ID，且不会再次执行旧输入。DSH 日志没有私有提交事件，聊天中没有额外的 boss
消息。记录在 `.local/input-recovery-nov04/e2e-journal-final.log`，lint、typecheck 与改动检查通过。
未运行全量测试，未更新正式 Desktop，按主人最新要求未构建或安装 iPhone。

## 原生结束边界收到排队输入（2026-11-04）

正式会话 22:27:20 和 22:28:33 的 `HARNESS_REJECTED / session disposed` 是接线的生命周期错误：
Claude 已成功结束，OAR 已释放本轮原生进程，但 DSH 仍在消费同一轮的镜像步骤，
并接纳了新的排队输入。旧适配器把这条新指令 steer 给已经释放的原生进程，因而被拒收。
这不是任务里的操作失败，也不是 GitHub 凭据问题。

现先消费旧进程尚未回放的工具步骤、结果和最终回答，再在成功且没有工具调用的终止边界，
以相同原生会话 ID 恢复下一次原生运行。只提交尚未转发的消息，保留已转发 ID 和子智能体身份，
不重复执行最初的任务，也不丢弃旧回答。结束与 steer 竞争时，仅接受 OAR 明确报告的
`disposed`、`runtime_exited`、`no_active_turn` 这些提交前拒收；传输不确定、原生失败和停止
继续按失败或中断处理，不自动重发。

7 项相关逻辑用例通过。Desktop 随附 CLI 的隔离真实 DSH、真实 Claude/Codex 中，
两项端到端通过：在原生即将结束时排队并插话，两个回答均保留，原生会话身份不变，
两条指令各提交一次，模型请求恰好两次。只替换模型服务，没有调用正式会话或修改其历史。
记录为 `.local/device-logs/blank-relaunch-nov04/handoff-logic-final.log` 和
`handoff-final-e2e.log`；修复已打包，尚未更新正式 Desktop。

## 恢复后的第一个回合被提前结束（2026-11-18）

现象（主人：“为什么忽然就已完成了，然后也没有后续内容了”）：Claude 登录过期（`AUTH`，“this login reached its time limit
and cannot be renewed”）使上一轮失败，主人重新登录后发“继续”，界面只显示“已完成，用时 4 秒”，没有任何内容；
实际上 Claude 一直在干活，只是 DSH 已经不在回合里，那一分多钟的工具调用和文字既没显示也没写进 DSH 的会话日志
（只在 Claude 自己的 transcript 里），直到主人的下一条消息开了新回合才恢复。

原因（DSH 会话日志与 Claude transcript 对时间戳得到）：上一个进程被收掉时，一个后台命令还没结束。恢复时 Claude
先处理它留下的通知（“Background shell command didn't finish before the previous session ended”，只写进 transcript、
不调模型），这是 Claude 自己的一个回合，几毫秒内就以空的助手消息和 `result` 结束；`oar.mjs` 把这个结束当成了
“继续”那一轮的结束（日志里 `assistant/message []` 之后紧跟 `turn/end completed`，与 Claude transcript 里通知出队相差 1 ms），
而提示词在这之后才被接上并回答。

修法：恢复的 Claude 会话（`queuesSteer` 且有 `resume`）也把提示词放进 `waiting`，和被复用的进程一样；成功的结束先被
扣住，等 Claude 回放确认接上了这条提示词（`user_message` 带 `inputId`）就立刻继续这一轮，不再等 5 秒窗口里的下一个活动。
没有被接上时仍按原来的 5 秒窗口释放；失败的结束不扣。一个单元用例（`tests/oar-driver.test.ts`）在旧逻辑上失败
（只剩一个 `turn-end`），新逻辑通过；相关 46 条通过。没有用真实 Claude 复现（没有保留原始帧，只有上述两份日志），
也没有更新正式 Desktop。

## 原生子智能体与 DSH 团队（2026-11-04）

`teams.mjs` 把 harness 自己启动的子智能体投影到 DSH 既有的 Agent Team 和子会话目录。原生 CLI 继续决定委派、
工作、通信和结果交付；DSH 只记录和显示，不再启动另一份研究。根会话的工作流 status 不受影响。

- OAR 的 `task_started` / `task_updated` / `task_ended` 建立和更新成员、任务及其子会话；shell、MCP、ambient
  和非智能体任务不冒充团队成员。Claude 按 `agentPath` / 原生工具调用关联内容，Codex 按原生 child thread ID
  关联；子会话的文字、推理、镜像工具和结果不会进入根会话。
- Codex 0.162.1 的原生多智能体 v1 使用 `collabAgentToolCall`，v2 使用 `subAgentActivity`。本地 OAR 同时处理
  两种记录；v1 的 spawn 工具完成只代表已创建，子任务结果以真实子线程回合结束或原生状态快照为准。祖先与兄弟
  之间的通信不建立新的子任务归属。
- 子会话使用独立的 DSH 观察适配器，读取同一条 OAR 记录流，沿用现有消息及工具卡片。委派输入标为
  `dudu-native-subagent`，不冒充 boss 留言。观察适配器不出现在可选模型列表；子智能体用量记在各自子会话，
  不额外加回根会话的原生总量，详见下方 2026-11-12 的统计修复。
- 根助手先回复、原生子任务仍在运行时，保留 OAR 进程，并延后会让 DSH 停止的最终 step/turn 边界。原生根助手
  接收研究通知后继续原回合；最后一个子任务结束而根助手没有继续时，沿用 5 秒跟进窗口后释放。停止根回合保留
  原生明确标为后台运行的子任务；原生任务结束、进程退出和卸载按各自事实收尾，不把进程退出伪装成研究完成。
- 成员、父子目录和任务都写入 DSH 的标准事件；成员使用稳定的原生身份，任务沿用 `task-N` 编码。原生子智能体
  再次工作时沿用已有记录，正常结束不重新创建成员。现有团队任务枚举没有单独的失败/取消状态；这两类任务保留
  pending，具体失败或中断在子会话的真实回合结果中显示，不标为 completed。
- 已观察到的子任务身份随父助手消息的 `source.replayState` 保存；新一轮只恢复关系，不恢复“正在工作”。
  Codex 的 OAR 投影用同一份事实识别原生续用事件，收到新的活动才继续同一个 DSH 子会话。没有新活动时不会
  启动观察回合、修改任务或读 worker 对话生成进展。
- Claude 通过 `SendMessage` 续用子任务时，新的 `task_started.toolCallId` 是本次派发调用，子输出仍沿用最初
  `Agent` 的 `agentPath`。保留原始输出关联，不用新派发调用覆盖它。原生同步追加的回答只携带原生身份；
  分析同一原生会话时保留此前已观察到的子任务关系，不能因该回答缺少 `nativeSubagents` 就将它们丢弃。
- 打开团队成员时，只有本插件记录的原生子会话才从团队按钮的默认 continuable 地址改为 one-shot。页面、工具
  卡片和只读输入区完全沿用 DSH；不会允许在 DSH 独立给原生子智能体发消息、恢复或停止。

- **原生会话同步的代价**（2026-11-07，主人在手机上发消息转了约 4 秒：“为什么会一直转转转发不出去？”）：面板的客户端每 5 秒为打开的会话、每 15 秒为所有会话请求 `sessions/sync`，`loadOnce` 过去的做法是先把整份 Claude 记录读一遍（这个对话的记录 659 MB、上千张图，单独读一遍实测 5.07 秒），再为图片读第二遍（没有缓存），读完才由 `sync.mjs` 发现会话的智能体正在工作而推迟；推迟时 `checked` 不记，所以下一次请求又全部重来。结果是 DSH 宿主的主线程几乎一直满载（`ps` 看是约 96% CPU，`sample` 看全在 `fs` 回调里的 JS），手机的请求排在后面。现在：智能体正在 DSH 里工作的会话**一个字节都不读**（`sync.mjs` 的 `busy`，两处共用一条规则）；为图片读的那一遍和历史一样按记录的状态（大小加修改时间）缓存 2 分钟；被推迟的同步，同一状态的记录 60 秒内不再试（`fresh` 或记录变大除外）。测试 `tests/native-sessions.test.ts` 的 “the synchronization does not read the transcript…”（监视 `fs.createReadStream`，数假智能体被问了几次；三条各去掉一条都会失败）。代价仍随记录大小线性增长：只看末尾就能判断“有没有新东西”的做法没做。**尚未装进主人的 Desktop**（`desktop:update`）。

- **Mac 重启后的第一次同步**（2026-12-28，启动后 `assignment.titles.restore` 57 秒、`sessions/sync` 66 秒）：判断“会话文件没变”的指纹（`host/session-storage-witness.mjs`）原来含磁盘设备号，macOS 重启后设备号会变，标题缓存和同步检查点因此全部作废，131 个事项会话共 829 MB 重读一遍。现在指纹只含路径、inode、大小和纳秒时间；旧指纹在装上这一版后的第一次启动时作废一次，之后重启不再重读。
  `sessions/sync` 的 HTTP 请求最多开 `LONG_POLL_MS`（3 秒），没做完的会话在 `remaining` 里返回，页面接着问；正在读的那一个不会重来，下一次请求等同一次读取。嘟嘟自己调用 `sessions/sync` 能力时仍一次做完。

- **原生同步怎样把两边对上账**（2026-11-27，`host/providers/native/sync.mjs` 的 `nativeUpdates`，纯函数）：同步只追加“两边共同的最后一条用户消息”之后的原生内容，DSH 已有的记录从不改写；
  DSH 里最新的一条“人说的话”在原生记录里找不到时，认为 DSH 超前或原生被回退过，整个会话什么都不补，而且不提示。这条保守规则本身没有错，但对账的几处曾把不是人说的话、或只是写法不同的话
  当成“对不上”，让同步对整个会话变瞎：NAT-1（嘟嘟里跑的 Claude 会话）因此在一次强制更新把最后一条回复藏起来之后补不回来（那条回复只留在 DSH 日志里失败的尝试中，见 `docs/` 之外的复盘：
  记忆笔记 `forced-update-hides-held-answers-2026-11-27`）。现在的规则：①DSH 自己为它的模型写的 `user/message`（`time-context`、`runtime-context`、`agent-instructions`、`skill-catalog`、
  `model-selection`、`user-approval`、`repeat-tool-reminder`）不算人说的话（`DSH_CONTEXT`）；②两边的同一条消息按文字对：图片的位置和个数不比（DSH 把图片写在文字前，Claude Code 写在文字后；
  丢掉的图片在文字里是 `[image]` 标记），只有纯图片的消息才比个数；③Claude 记录里，回合中间发的消息（Claude Code 把它作为下一次请求的附件 `queued_command` 交给模型，不是 `user` 记录；
  `queue-operation` 里写着 `absorbed_mid_turn`）读成下一步的 `input`，和 Codex 的读法一致（`claude-history.mjs` 的 `turnsOf`）；④回合中间发的消息，DSH 写在它到达时开始的那一步，原生写在
  吸收它的那次请求，可以差好几步：核对内容时不比它的位置，DSH 已有的（`known`）不再说第二遍。仍然保守的情形：DSH 最新的人说的话原生没有（比如发出后几秒就被停止、harness 没来得及记）时不补，
  要等之后有一条两边都有的消息才恢复对账，而那时只补“最后一个对上的回合”，更早丢的回复补不回来：所以修复要在断点之后的第一次同步（打开、启动或 15 秒内）完成。
  验证：用 NAT-1 的真实数据离线、只读地重放，断点后的状态补回丢掉的 279 字回复（`turn/start`、`step/start`、`assistant/message`、`step/end`、`turn/end` 共 5 条，作为紧接在失败回合后的新回合），
  55 个关联 Claude 会话重放，新旧代码都补 0 条、都没有报错；单元测试 `tests/native-sync.test.ts` 三条（含按这次事故的形状做的）和 `tests/native-claude.test.ts` 一条，旧代码下前两条红。没有在真实 DSH 里试过。
- **Pi 和 Antigravity 的原生同步**（2026-11-27）：OAR 没有“列出会话”的接口，所以这两个只做一件事：DSH 里跑在它们上的会话，用它们自己的存储补回 DSH 丢的内容；不进面板的列表和搜索，也不能载入。
  对账仍是 `nativeUpdates`；读取器在 `host/providers/native/index.mjs` 的 `STORES` 里登记（`summary(id)` 按 id 找到会话，`history(summary)` 读成各 harness 共用的历史形状）。DSH 的每条回复里写着原生会话 id
  （`replayState.nativeSessionId`），`links.json` 里是 `pi:<id>`、`antigravity:<id>`，打开会话时（`recover`）自动补上链接。
  **Pi**（`pi-store.mjs`）：目录是 OAR 启动 Pi 时用的那个——`OAR_PI_AGENT_DIR`，否则 `PI_CODING_AGENT_DIR`，否则家目录下的 `.pi/agent`（家目录取 `HOME`，再取 `USERPROFILE`）下的 `sessions`；OAR 还传了
  `--session-dir`，所以 Pi 自己设置里的 `sessionDir` 挪不动它。里面按工作目录分文件夹（文件夹名把路径里的 `/ \ :` 换成 `-`，Windows 上含盘符），这里不重建文件夹名，而是在所有文件夹里按 `_<id>.jsonl` 找，
  所以和文件夹的编码方式无关。文件是一棵树（`id`/`parentId`），只读最后一条所在的那条分支；调用都有结果之后、下一次请求之前收到的用户消息读成下一步的 `input`；工具名按 DSH 自己的 Pi 会话写（`pi_<name>`）。
  **Antigravity**（`antigravity-store.mjs`）：`<gemini 目录>/antigravity-cli/conversations/<id>.db`（gemini 目录是 `GEMINI_HOME`，否则家目录下的 `.gemini`，Windows 的家目录取 `USERPROFILE`，和 OAR 一致），
  一个会话一个 SQLite（WAL），用 `node:sqlite` 只读打开，不改它的文件；变化的戳记把 `-wal` 的大小也算上。步骤是没有公开定义的 protobuf（`protobuf.mjs` 是不依赖定义的线格式读取器）：用到的字段在
  `antigravity-store.mjs` 开头逐个写明（类型 14 用户输入、15 模型回复、132 工具结果），不认识的步骤跳过，所以 agy 改了格式只会读成更短的会话，不会崩，也不会补错。工具名按 DSH 自己的 agy 会话写（`antigravity_<kind>`）。
  对账为此放宽了两处（`remainingSteps`）：①思考块不参与“两边是否一致”（agy 库里存的是摘要，DSH 收到的是流，各家写法本来就不同）；②DSH 为它续接的回合在回复前加的 `\n\n` 不算差异。
  验证（只读，真实数据）：Pi 99 个会话全部读通（最大 87 MB，不到 0.4 秒），两个关联会话和 DSH 记录逐条对上；像丢回复那样把 DSH 记录截在回复之前（补上 DSH 自己会写的“中断”回合结尾）再重放，Pi 7/7 补回且文字与原记录一致；
  agy 三个关联会话 112 个截断点，83 个补回且与原记录一致，28 个多出文字，多出的是 agy 库里有而 DSH 从没记下的回复（`d3de1fce` 里第 10、15、28、37 轮共 4 条），只有 1 个放弃（DSH 少记了中间一次工具调用，两边对不上，
  保守不补）；55 个关联 Claude 会话重放结果不变。单元测试 `tests/native-pi.test.ts`、`tests/native-antigravity.test.ts`，`tests/native-sessions.test.ts` 一条经 `createNativeSessions` 找链接并补回。
  没有做的：没有在 Windows 上跑过（路径规则照 OAR，单元测试用 `path.win32` 算过）；没有在真实 DSH 里试过；Grok、Kimi、OpenCode 等其余 harness 没装在这台机器上，没有照猜测写读取器。

团队入口使用 DSH 自己的 Agent Team 扩展；测试启用宿主随附的 `experimental-agent-team` 及其客户端模块，
不从 npm 安装另一个版本，不复制其 UI。当前 Desktop 已配置该扩展的 profile。

边界：只记录更新后实际观察到的工作，不回填猜测历史；没有收到的子会话内容不编造。Claude
只报告任务结果而没有逐条内容时，保留其原生结果；不按通知中的任意路径直接读取文件，也不调用 Dudu 生成额外
总结。现有父会话仍可通过原生工具继续委派和恢复子任务。独立子智能体控制和手机专用操作未新增。

针对性验证使用 Desktop 随附的 CLI、真实 Claude/Codex 和隔离的 DSH，仅脚本化模型服务。两个供应商的
原生研究均能出现在宿主 Agent Team，打开子会话查看真实结果、刷新后重开、重启 DSH 后继续原生子任务，
仍沿用同一成员、任务和子会话。两种供应商的停止回归也分别通过，停止不被标为完成。这 4 项端到端分批通过；
Claude 最后一次补验包含上述原始输出关联修正，记录在 `.local/native-subagents-nov04/claude-lineage-retry.log`，
另 3 项在 `e2e-desktop-verified.log`。截图已检查，沿用宿主的团队弹窗和 one-shot 子会话页面。
本轮供应商替换、执行路由和镜像重绑的 3 项逻辑回归通过；原有相关 OAR 投影及运行期测试的结果保留在同目录。
未运行全量测试，未更新正式 Desktop，也未验证实体 iPhone。

### 停止父会话时保留后台子智能体（2026-11-20）

HOU-19 的两个 Claude `run_in_background: true` 研究任务，在父会话被停止时一起被标为中断。
共享驻留判断原来排除了所有 `taskType: agent`，随后父回合退出又调用团队观察器的 `end()`。
这既会释放仍有后台子任务的原生进程，也会提前结束其 DSH 镜像；Codex 同样经过这条逻辑。

只读检查本机 Claude 2.1.326 的协议定义及 interrupt handler，确认 open-input stream-json 在声明
`perTaskStopAffordance` 后，原生 Stop 保留后台 agents/workflows；stdin 关闭仍会清理任务。
现有 OAR 补丁已在 initialize 声明该能力，现在仅有团队观察、没有 DSH jobs 注册表时也启用，
避免原生 interrupt 先于宿主保留逻辑杀掉子任务。没有改写原生 interrupt 协议。

现在明确 `background: true` 的非 ambient 子智能体和原有后台命令一样保留进程。团队观察器归
`OarResident` 的原生进程生命周期所有，持续接收同一条原生记录流，不随父回合的停止或替换结束。
再次输入沿用同一进程、观察器和用量基线；设置变更被原生拒绝时保留旧后台工作，不重发消息。
最后一个后台任务结束后仍保留原有的 5 秒原生跟进窗口，窗口中的新输入复用同一进程。
子任务按自己的完成、中断和失败更新；实际进程退出时使用 OAR `reduceTaskState` 的结算结果，
区分显式释放与意外退出，避免沿用父会话的中断结果。失败子回合不先发成功的 tool-free stop 边界。
子任务的生命周期走原生事件；没有为后台子智能体增加轮询。插件卸载、归档释放和单任务原生停止
仍按原来的所有权与控制合同执行。

核对 OAR 0.120.0 后，Claude、Codex、OpenCode 2.3+ 的原生后台子任务均适用共享修复。
Grok、Qwen、Qoder 也有任务事件，但当前投影不提供后台标志，不能据此声称停止父回合后仍独立执行；
其余已接入 runtime 没有观察到该类子任务报告。没有推断后台属性或另写厂商协议。

验证使用脚本化 OAR 记录和实际 host/driver/team 代码，不启动原生模型或 DSH：覆盖父会话停止后
子输出与结果继续入子会话、多个后台子任务、再次输入、设置拒绝、单任务中断、进程退出、清理、
以及用量不重复累计。界面/真实 CLI 验证需单独按主人的要求运行；可复用隔离 DSH 的 harness
恢复与失败流程，增加父回合停止后子任务继续运行的断言。未更新正式 Desktop。

## 模型菜单要和 Claude Code 自己的一致

模型列表由 OAR 向 harness 要（Claude 是 `claude` 的 `list_models` 控制请求，不用 token）：这台电脑上返回 13 个，和 `/model` 一样——`Default (recommended)`、`Opus 5.5`、`Fable 5.1`、`Sonnet 5.5`、`Haiku 5.5`，以及 Haiku 4.5、Sonnet 5、Opus 5、Fable 5、Opus 4.8/4.7/4.6、Sonnet 4.6（2026-11-01 实测）。菜单里的名字取 harness 自己的 `displayName`；如果它只给了别名（`Opus`、`Default`），就用它今天指向的版本补全：`Opus 5.5`、`Default (recommended) · Sonnet 5.5`，这样选的和跑的是同一个（`oar.mjs` 的 `modelName`）。载入已有会话时，起始模型取对话里实际用过的那个，按名字、再按别名指向的版本找，别名优先于 `default`（`native/index.mjs` 的 `modelFor`）。

2026-11-03 修复模型目录失败后无法恢复的问题。DSH 的全局目录会把供应商局部失败存入 `failures`，同时标为 `ready`；原来的菜单重新读取只返回该缓存，网络恢复后仍可能没有可选模型。`client.js` 的供应商作用域现在在明确读取菜单时检查当前供应商的失败，先调用 DSH 既有的 `catalog.refresh()`，再共用其进行中的加载请求；不因为其他供应商失败而反复刷新正常供应商。浏览器恢复联网、供应商设置保存或“重新检测”成功后，也通过同一入口刷新目录。不轮询，不重发聊天，不修改已保存的供应商启用状态、模型选择或思考等级，仍复用 DSH 的完整模型菜单及错误显示。

定向验证使用隔离的真实 DSH 和脚本模型复现供应商 `ECONNRESET`，没有修改正式 Desktop 的网络或配置。修复前，网络已恢复但重开菜单仍读旧的失败缓存；修复后 3 项端到端通过，覆盖重开菜单、恢复联网和设置重新检测，并检查模型切换、思考等级及刷新后持久选择。正常菜单沿用共享缓存，不因每次打开而重复请求。供应商设置的启停、路径和检测交互另有 1 项通过，lint、typecheck 和改动检查通过；未运行全量测试，未安装或重启正式 Desktop。

## 载入的会话里的图片

你贴进 Claude Code 或 Codex 的图片，载入 DSH 后是真正的图片，不是“[image]”字样（主人 2026-11-01）。读的时候按字节认出真正的类型，不取链接；载入时每条消息的图片作为一批交给 DSH 的附件服务（`ctx.attachments.saveImages`），用户消息的内容按原来的顺序写成 `[{ type: 'text' }, { type: 'image', attachment }]`，和 DSH 自己存粘贴图片的写法一样。Claude 的图片在载入时再读一遍文件取出（base64 很大，不进共享的历史缓存）；Codex 的 `localImage` 只记文件路径，载入时才读。超过 DSH 限制、读不出或不是图片的，留一个“[image]”标记；附件服务不在（旧的 DSH）时和以前一样。图片的任何问题都不让载入失败。会话弹窗里的预览仍是文字，一串图片只显示一个“[image]”。Claude 自己写在文字里的“[Image #1]”是你的话，原样保留。

## 终端接着聊

OAR 默认让 Claude 以 `sdk-cli` 入口运行，这样的会话**不会出现在终端 `claude --resume` 的列表里**（用会话 id
`claude --resume <id>` 仍然可以）。所以每个会话都带 `CLAUDE_CODE_ENTRYPOINT=dudu`，这是已在真实选择器里验证过的做法。

Codex 经 app-server 创建的线程，`codex resume` 本来就能列出。

同一个会话不要同时在 DSH 和终端里写：Claude 没有会话锁，两个进程会各写各的记录。启动前会查 `~/.claude/sessions`，
发现别的进程正占用就拒绝并说明。Codex 自己有单写者限制。

## 停止、原生压缩与接入检查（2026-11-02）

- 停止信号监听整个 DSH 回合，包括两个模型流之间等待镜像工具的时间；通过 OAR 的 `abort` 中断原生工作，再由 `dispose` 释放连接。后续回合等待同一份释放 Promise，避免旧 writer 尚在就恢复会话。启动过程中取消时，最终取得的 OAR session 直接释放，不发送已取消的指令。原生进程完全由 OAR 管理。
- 2026-11-03 补齐 Claude 启动阶段的取消：此前 `runtime.session()` 尚在等待原生恢复、SessionStart hooks 或设置/用量读取时，还没有可供调用 `abort()` 的 Session，DSH 的停止要等它返回才处理。Claude provider 现在将本轮信号通过本地 OAR 的可选 `openSignal` 传入；OAR 立即使用既有进程释放逻辑，等待实际退出后拒绝启动，不发送已取消的输入，随后移除启动监听。已打开的 Session 继续走原来的 abort/dispose。
- 本次正式会话日志中，00:21:53.273 开始的回合在 00:22:14.246 以 `aborted/user` 结束；该回合没有模型输出或工具调用，原生 transcript 也没有对应的新输入。日志没有保留按钮点击和原生启动控制的时间，不能据此计算点击到停止的实际延迟，也不能断言具体卡在启动的哪一项。隔离 DSH、真实 Claude 与一个等待 30 秒的 SessionStart hook 可复现旧实现点击停止后超过 5 秒仍不结束的问题；回归测试还检查停止后原生子进程已退出、取消输入未调用模型、界面恢复发送按钮，以及下一条消息继续使用同一原生会话。
- 修复后的针对性端到端 3 项全部通过，分别覆盖恢复启动、等待模型、运行原生工具；最后一次测试从点击到持久回合结束分别为 345、103、73 ms，仅代表该隔离环境的观测。工具测试禁用 Claude 的自动后台任务，等待真实 shell 启动标记，避免把已转入后台或已结束的工具当作仍在执行；停止后也确认 shell 已退出。另有 6 项取消与 writer 释放逻辑测试、lint、typecheck 和变更文件检查通过，未运行全量测试。记录在 `.local/claude-stop-*-nov03.log` 与 `.local/claude-stop-nov03/incident.json`。正式 Desktop 的更新脚本因本任务运行在 DSH 内而在安装前拒绝热更新，原运行构建保持不变；修复已打包，任务结束后需从外部终端执行 `npm run desktop:update`，不能绕过保护在本回合内替换适配器。
- 原生 `compaction_started` / `compaction_ended` 已接到 `activity.mjs`。通过 DSH 既有 `command/run` / `command/done` 发布 `compact` 行，复用截图中 `compact · 正在压缩…` 的控件、图标、动画和语言；来源为 `dudu-harness`，没有伪装成 boss 输入。结束、失败、停止和释放均配对收尾。Claude 只报告结束边界时，仅记录已完成的行，不编造开始时间。
- 压缩由 Claude/Codex 自己进行。DSH 的副本保留完整可见历史，不写 `compaction/summary`、不替换 surface，不伪造摘要、压缩条数或节省 token。DSH 用于自动压缩判断的上下文容量仍保持保护值；不能把它改成原生容量，否则会引发第二次压缩。此前 11:48:31 至 11:50:12 的约 101 秒等待，已由原始 rollout 中的 `task_started`、`compacted` 和新输入时间确认是原生压缩；更早的 active-writer 报错是独立事件。
- **手动 `/compact` 已接通 Claude 与 Codex。** 此前适配器给 DSH 的辅助摘要请求返回空文本，后来只改成“不支持”提示，均未完成实际需求。2026-11-02 最初通过本地 OAR 扩展接通；2026-11-07 升级到官方 0.92.0 后移除重复实现，直接使用官方 `compact({ signal })` 的完成结果与原生证据，包括 Claude 对内置 `/compact` 命令身份的检查。仅 `completed` 算成功；拒绝、失败、中断、未确认均保留对应结果。信号停止等待不等于取消原生工作，主机仍调用 `abort()` 并等待 `dispose()` 实际释放后才能让下一条消息开始。
- `commands.mjs` 仅覆盖当前原生 Agent 的命令，切回 DSH 模型时撤下。命令注册表只记录一对 `command/run` / `command/done`，不额外伪造自动压缩行、不产生 boss 消息，也不写 DSH 的 `compaction/summary`。空会话沿用宿主的无历史结果。收到请求不代表成功：必须读到根会话的 Codex 压缩 item / Claude `compact_boundary`，再收到成功的回合结束；子线程事件不计入。Claude 把错误文字放在成功 result 却没有压缩边界时仍判失败，并保留原始诊断。
- 手动压缩通过公开 `agent.runMaintenance` 独占空闲 Agent；新消息留在收件箱，OAR 完全释放 writer 后才进入下一轮。忙时拒绝第二次操作；失败、取消、Agent 释放或插件卸载都会清理本次原生 session。DSH 命令注册表可能先发布请求取消的错误行，maintenance 仍等待实际释放，避免下一条消息撞到 active writer。适配器的辅助摘要路径继续明确拒绝，防止 DSH 再压缩可见副本；自动原生压缩沿用原接线。
- 手动命令的取消沿用 DSH 自身语义：从聊天框发起的请求绑定当前页面，执行中刷新会取消请求；不会伪造跨页面仍在运行。成功后刷新保留命令结果，后续继续同一个原生会话。自动压缩属于原生工作回合，其刷新恢复接线不变。
- 排队输入的后续回合进入压缩，视为原生重新活跃，持续观察；不会在等待第一段文字时关闭连接。已转发输入后来出现 `input_dropped` 时明确失败，不把拒收误报为成功。
- OAR 原生子线程同时按 `sessionId` 和 `agentPath` 隔离；Codex 子线程即使 `agentPath` 为空，其文字、压缩和回合结束也不会进入或结束父会话。父级实际报告的总用量仍正常计入。
- 已知 harness 失败通过 DSH 标准流的 `finish.reason.failure` 传递 `{ code, message }`，保留启动失败、拒收、退出、登录等分类和原始原因。DSH 会把外部 `Error` 上自加的 `code` 归为 `UNKNOWN`，因此只在适配器边界把本插件的错误转换为结构化结果，不复制宿主错误类，也不采信第三方任意附带的错误码。中断仍结束为 `aborted`；失败不会自动重发任务。已写入旧日志的 `UNKNOWN` 不回填猜测的分类。
- 修复恢复会话后镜像工具显示 `UNKNOWN_TOOL`：DSH 的 `AgentOptions.provider` 仍是创建时的宿主默认值，实际供应商由持久化的模型选择和请求头决定。创建、热加载和重新检测时读取该投影；每次真实适配器请求前再按正在运行的路由核对。供应商停用、重启用或更换路径时移除旧镜像并绑定当前 bridge；注册失败会撤下本次已注册的工具，明确失败。镜像只等待原生结果，不重新执行命令和补丁。
- 正式会话第 78 轮的 `turn/start` 为 2026-11-02 11:51:20（Asia/Shanghai），12:25:48 的 `unknown tool` 提问作为同一轮中的补充输入进入。12:32:47 显示约 41 分 27 秒与该起点一致，包含整轮工作和等待，不是最新一条提问的单独耗时；没有更改 DSH 的累计计时或把补充输入伪造为新回合。

本轮逐项核对后的边界：

| 接入项 | 现状 |
|---|---|
| 新建、resume、项目目录、模型、思考等级、附件和回合内追加输入 | 通过 OAR；已有针对性回归，本轮增加停止后立即再发与压缩验证 |
| 文字、可读推理、工具调用和最终结果 | 已接；本轮修复恢复会话后已知工具未注册的问题，核对实际工具结果，长结果按现有上限截断 |
| 原生 token 用量与缓存 | 已接，累计计数去重，缓存与普通输入按 DSH 口径分开；未知数据不编造 |
| 原生压缩运行状态 | 本轮补齐，使用 DSH 原控件；无摘要文本的原生报告不显示虚构摘要 |
| 工具 stdout 的实时增量 | 尚未映射；当前 DSH 镜像工具公共执行接口只有最终结果，没有通用的 partial-result 发布口。DSH 的 bash job 服务管理的是它自己启动的进程，不能把外部 Codex 命令伪装成该服务的 job |
| 原生上下文占用、模型实际回报、后台任务细节 | OAR 能读到部分事实，但当前 DSH 的普通 LLM stream 无对应进度字段；底栏的上下文估算不是原生上下文百分比。没有因此改变自动压缩阈值；原生子智能体通过独立观察会话及标准团队事件显示，见本页 2026-11-04 的接入说明 |
| 授权和结构化提问 | OAR 0.92.0 仍无通用公开回复入口，明确拒绝无法回答的请求；Claude 的 AskUserQuestion 当时不提供（2026-12-28 起提供，Codex 的 2026-12-29 起）。不能静默批准或让进程无限等待 |
| 列表与同步 | 原生只读，沿用现有 ID、草稿和事件流；外部终端正在压缩时的实时状态尚未从只读历史重建 |

测试使用 Desktop 自带 CLI 的隔离 DSH web、真实 OAR 与 Codex，仅模型服务脚本化。本轮相关端到端 18 项经针对性复跑全部通过：续聊、工具、停止与压缩 8 项，图片 1 项，同步 9 项；不是全仓端到端一次性全通过。验证包含原生自动压缩、原控件可见、页面刷新期间继续显示、压缩后新输入只发送一次、停止时压缩行先于回合结束收尾，以及命令输出、退出码和补丁落盘。首轮有一个侧栏测试未保证实际切换会话，导致它及依赖其数据的小窗测试超时；明确先切换到另一会话后，同步组 9 项完整复跑通过。合成 Codex 会话初始化使用隔离环境和与 DSH 一致的可写工作区默认值，避免测试自身的只读默认值干扰补丁检查；实际只读、可写与完全权限切换另经真实 OAR 探针核对。日志在 `.local/native-cancel-nov02/`。没有向正式原生会话发送检查消息，也没有修改其配置或记录。

同日补齐手动压缩后的针对性回归：13 项端到端在最后一次运行中全部通过，用时约 66 秒；另有 8 项相关逻辑测试、typecheck 与 lint 通过。端到端包含手动压缩 7 项（空历史 1 项，Claude / Codex 各自的聊天框触发和压缩后续聊、失败与取消、输入排队），浮窗 2 项，以及原生 TUI 同步与缺失关联恢复 4 项。使用 Desktop CLI 的隔离 web、真实 Claude / Codex 和仓库内的 OAR；只替换本地模型服务。压缩已实际写入原生 transcript，后续模型请求包含该摘要，DSH 里仍是原会话且没有额外摘要或 boss 消息。首次手动检查中的测试错误已修正：计数应区分宿主注入的用户角色上下文；手动请求在页面刷新时应取消；同步测试不再依赖另一个未选中用例创建的会话。不是全量测试结论，也没有更新正式 Desktop。

## iPhone 供应商与侧栏（2026-11-02）

手机的 `catalog.get` 返回现有模型目录和 `providers`（供应商 ID、显示名、模型 ID 列表、
默认模型 ID、宿主默认标记）。与桌面的新任务选择一致，Claude 和 Codex 保留各自路由，
DeepSeek Account、官方与其他普通模型路由归在 DeepSeek 组；不列空的供应商。
`session.create` 可带 `modelId`，先从宿主目录校验，再创建/复用空会话并调用
`session/selectModel`，完成后才返回。没有模型的旧请求仍沿用宿主默认值。

原生新任务的供应商、项目、模式复用既有胶囊与列表弹窗；模型和思考等级留在原有模型弹窗中，
按供应商筛选。已有内容的会话不提供跨供应商切换。切换空会话供应商期间阻止发送，
迟到的回复不能覆盖另一个会话或电脑。

会话摘要保留可选的 `providerId`、`agent`，2026-11-15 起用 `sessionState` 替代 `agentState` 和完成标记；旧缓存可以读取，但不把旧标记当成已读凭据。
桌面和原生共用 `sessionStateForActivity`：现场等待不算前台处理中，前台处理优先于未读，其后依据独立持久已读记录显示未读或空闲，见 `docs/session-status.md`。仅为缺少标题或供应商的会话读取展示投影，
使用短缓存及并发上限，读取失败不阻断整份列表。不为此读取工作对话做审核或调用模型。
原生 Logo 由 `scripts/sync-agent-assets.mjs` 从桌面当前矢量生成，构建时自动同步并带上许可。

针对性验证：真实 DSH 与 OAR 的隔离 web 中，三个供应商各自从手机桥接接口创建会话、
发送一次、读回回答和侧栏完成标记，3 项通过；仅模型服务使用测试替身。
原生连接、供应商选择与 Logo 资源的 16 项相关测试通过；三个界面行为经针对性复跑通过，
覆盖侧栏图标和状态、供应商选择后切换项目、按供应商筛选模型与思考等级。
已对照现有原生控件检查模拟器截图，最终 iPhone Release 构建、lint、typecheck 与
`git diff --check` 通过；未运行全量测试，未安装到正式 Desktop 或实体 iPhone。
这不代表真实账号、实体 iPhone 或权限问答的额外验证；OAR 的既有授权边界继续适用。

## 已导入会话的同步与标识（2026-11-01）

DSH 侧栏用公开插槽 `sidebar.session.row.leading` 显示 Claude、ChatGPT、DeepSeek 的品牌 logo；ChatGPT 统一使用主人 2026-11-02 提供的 `ChatGPT.svg`，保留原始路径与比例，浅色显示黑色，深色随前景色显示，无独有白底、边框或内缩。侧栏、会话、事项、提及菜单和办公室标签共用 `AgentLogo`。头像外框一致，@ 候选里统一为 20 px。运行中的状态点由 DSH 自己显示。图标读取会话的模型投影，会话行在原有缩进上向右增加 16 px，工作区行保持原位置。

可见窗口在初次加载、会话列表成员变化、恢复焦点时检查原生历史，后台每 15 秒检查列表中的会话。正在打开的完整会话和事项小窗另有检查队列：DSH 侧栏切换或小窗打开时立即检查，保持打开时每 5 秒检查，DSH 工作停下来后也立即检查。它们使用 DSH 公开的 `retainedBy.mainView` / `retainedBy.duduIssuePreview`，不会排在其他长会话的批量读取后；检查期间收到的新触发在本次完成后再执行。隐藏窗口暂停轮询，恢复可见时补查。同步有新增事件时刷新列表元数据，对话通过原有事件流更新，保留会话 ID 和输入草稿。

2026-11-02 修正事项会话小窗串行等待 `issues/resume`、原生同步和列表刷新的问题。DSH 列表里已有的会话直接 retain / 打开，首次打开也不等待原生同步；已有记录先显示，外部 TUI 更新由原有前台同步通道补进来。未知或归档目标仍执行恢复、发现和列表确认；宿主恢复旧副本失败时再显式同步修复一次。准备步骤记住修复后的 ID；历史缓存由下述有界的 Controller 引用负责。

2026-11-03 修正每次打开会话都重新“载入历史”的问题。DSH 在最后一个引用释放时销毁该会话的客户端历史，
仅缓存会话 ID 无法保留内容。Web 插件现在为最近打开的 12 个会话保留 `duduHistoryCache` 引用，
直接复用 DSH 的历史、已加载旧页、投影及 follow 流。只在完整会话或事项小窗实际打开时加入缓存，
不预加载侧栏，不增加 Agent 工作回合；按最近打开顺序淘汰，目录删除或插件卸载时释放。
前台原生同步仍只认 `mainView` / `duduIssuePreview`，缓存引用不会被误当成正在浏览的窗口。
已有更新继续由原有 follow 流到达；整个浏览器页面重载、首次访问或淘汰后的会话仍需读取一次。
Web 的历史缓存仅驻留当前页面内存，不另存一套会话到浏览器磁盘。

打开操作最多等待 15 秒，超时沿用已有的失败提示与重试按钮。关闭、重试和超时会取消本次请求，等待宿主 ready 的引用也会释放，迟到结果不能挂回已关闭的小窗。事项 Agent 的“打开会话”悬浮帮助已按主人要求去掉，按钮原有 hover、焦点样式和读屏名称保留。

针对性测试暂缓原生同步和恢复请求，确认再次打开及放大不等它们结束，并保留草稿；最后一次隔离 DSH 运行里再次打开到已有内容可见为 66 ms。这只是该测试环境的一次测量，不是所有真实会话的耗时保证。外部 Claude / Codex 更新和丢失关联恢复另在真实同步用例中通过。

同日补充首开阻塞与超时回归：先用挂起同步请求复现旧实现的读取等待，再验证列表里已有的会话首开不等待它。相关端到端 10 项经针对性复跑通过，覆盖首次及重复打开、放大、模型和思考等级、图片与草稿保留、点外关闭及焦点、超时重试和取消，以及 Claude / Codex 原生更新和丢失关联恢复。关闭后的截图确认没有 Agent 的悬浮帮助。更新脚本相关逻辑测试 8 项、lint、typecheck、变更文件的单独 lint 和 `git diff --check` 通过；单独 lint 仍报告 shell 里既有的 4 项 effect 依赖警告。

初跑的模型菜单检查在再次展开处失败：宿主先发布所选思考等级，随后才在异步选择回调中关闭菜单，测试现等待操作结束并关闭后再展开。移除 Tooltip 后，悬停测试也改为直接等待 CSS 颜色变化。没有为测试修改宿主菜单。记录在 `.local/issue-preview-recovery-e2e.log`、`issue-preview-recovery-final.log`、`issue-preview-model-menu-final.log` 和 `issue-preview-desktop-update-tests.log`；未运行全量测试，未更新正式 Desktop。

2026-11-02 修正了关联丢失后永远跳过同步的问题。打开会话时若 `links.json` 没有映射，通过共享历史读取层读取持久日志中助手的 `source.replayState`，核对其 provider 与 Claude/Codex 身份后补回关联，再同步。检查不激活 Agent；显式删除、被隐藏的旧关联以及同一原生会话已有的新映射都不覆盖。没有原生身份的会话短期缓存检查结果，不每 5 秒重读整份日志。Claude/Codex 转写文件的尺寸与修改时间用于识别变化，显式加载绕过历史缓存。同步只读取原生历史，不向原生会话发消息或启动工作回合。

会话列表与预览头部的更新时间、最近排序使用对话记录的时间。Claude 从转写末尾向前寻找用户输入、模型输出、工具结果或回合结束记录中的有效时间，不把标题、模式、快照、系统注入和子会话的写入算作活跃；最多读取末尾 48 MiB，找不到有效时间时显示已有的“—”，不退回文件修改时间或当前时间。Codex 使用 `thread/list` 返回的更新时间，读取预览时不再以 rollout 的文件修改时间覆盖它。文件的 `mtimeMs` 与大小单独用于缓存失效和同步检测，不进入列表显示；文件被触碰或元数据重写时仍会检查变化，但不会把旧会话排到最前面。

`native/sync.mjs` 将原生会话和 DSH 的用户消息按顺序对齐，只追加最后一个共同用户回合之后的新内容。2026-11-02 修正了“只有上一轮、当前聊天一直不出现”的问题：已写入原生记录的进行中回合也显示，后续片段追加到同一个打开的 DSH 回合，真正结束时才写一次结束记录。Codex 同一回合里的补充输入按原顺序保留，不再只取第一条；预览与完整会话都能读到。只读取已有的消息项，不接管原生进程或向它发送消息。

Codex 用 `completedAt` 和 rollout 的 `task_complete` / `turn_aborted` 确认结束；另一个 app-server 读到 `interrupted` 但没有结束时间时仍视为未结束。Claude 用 `stop_reason` 和 `turn_duration`；`tool_use` / 尚无回答的输入保留为进行中。没有结果的工具暂不发布，不伪造空结果或把它记作完成。已有 DSH 输入尚未出现在原生记录、历史回退或答案分支不兼容时不覆盖。活动会话等待空闲，通过 live Session 的 `runMaintenance` / `append` 发布到既有流；已完成的冷会话仍使用独占持久化句柄。

进行中回合先通过 `sessionController.resolveAgent` 激活，再从 live Session 发布，避免普通恢复流程把刚导入的打开回合认作崩溃。maintenance 保留到观察到原生结束，每 5 秒检查原生文件的变化，窗口暂时隐藏也能收尾。DSH 收到新的用户输入或 Agent 被释放时，先以 `interrupted` 结束本地观察，再让宿主自己的工作继续；不打断外部 Claude/Codex。原生回合标识放在 `replayState.nativeTurnId`，进行中消息另记 `nativeComplete: false`。DSH 重启后从已记录的位置继续，不重发用户输入，不换会话 ID；重启导致的本地中断是一个边界，不会把每次轮询都各记作 Completed。

当前 Desktop 0.2.1-rc.5 的 `runMaintenance` 只更新 Session 投影，不更新 loop 另存的回合计数，直接追加回合后续聊会重复编号。同步在 maintenance 保留区内同步这个计数。这一处访问了 DSH 的内部 `phase.lastTurn`，不是公开 API；只在保留区形状与可写属性符合已验证实现时追加，其他 driver 暂缓同步，不猜测或写出不可恢复的日志。后续 DSH 若提供公开的外部回合导入或计数重读接口，应替换这里的兼容处理。

旧版本已经产生重复续段，或缺少首个系统节点的会话，由 `native/repair.mjs` 修复：仅处理纯导入事件、原生身份一致、没有 DSH 请求或收件事件且当前空闲的副本。从原生已完成回合创建新副本，保留标题、模型和思考等级，归档旧副本并迁移当前事项关联；旧日志仍在 DSH，原生记录只读。有真实 DSH 工作、未知事件、并发修改或归档失败时不替换。正常副本不会进入此迁移；同步响应中的 `replacements` 告知页面新身份，显式打开和预览会跟随它。

### 导入后继续对话的系统节点（2026-11-02）

v4 会话的第一个 surface 节点必须预留给系统提示。`native/session-events.mjs` 在第一个 `step/start` 后、第一条用户消息前写入空的 `system/message`，source 为当前格式的 `{ kind: 'system-prompt' }`。它不携带额外指令；DSH 在继续对话时通过自己的替换事件写入实际系统提示。增量同步不再添加这个开头节点。仅检查能否导入、读取历史，不能验证继续对话后的持久化兼容性；回归覆盖继续发送、重启与重新打开，其中 Codex 经真实 OAR/app-server 续聊，只将模型服务替换为测试模型。

此前适配器只用“最后一条不调用工具的输出”判断回合是否结束。旧回合在工具调用后中断、报错或结束，重开 DSH 后发新消息会被误认成仍在继续旧进程，出现 `The harness is no longer running this turn. Send the message again.`。现在以 DSH 的持久回合边界为准，只把本轮真实用户输入交给 OAR，历史里的任务、运行时上下文和指令不会重发。真正处在同一回合中途而进程已丢失时仍报错，避免静默重复执行工具。既没有 `sessionQuery.readSession` 也没有 `sessionController.inspect` 的旧宿主保留原来的消息推断，不具备这项恢复保证。

旧副本若已继续工作，可能包含 `system/message requires a protected first surface head` 错误，无法通过持久化服务读取，且不能从原生历史重建而丢弃 DSH 中新增的消息。`scripts/repair-imported-session.mjs` 是针对这个错误的离线恢复工具：

```sh
# 默认只读演练，使用当前 Desktop 自带的会话格式校验器。
node scripts/repair-imported-session.mjs /absolute/path/session.v4.jsonl.zstd

# 正常关闭 Desktop 后应用；运行中、写锁被占用或源文件变化时拒绝。
node scripts/repair-imported-session.mjs /absolute/path/session.v4.jsonl.zstd --apply
```

恢复保留同一个会话 ID、所有原有消息、工具输出、原生身份与捕获的模型请求，只插入一个空节点并调整已知的本日志序号引用，包括工具来源、标题、替换范围和 `developer/message.headerSeq`。跨会话继承、未知事件或其他格式损坏一律拒绝。它完整解码 DSH 的多帧 Zstandard 文件，先通过当前 Desktop 的完整校验，再将原始字节备份到 `.local/session-repairs/`，持有 DSH 同一把内核写锁并原子替换；备份和校验摘要保留供恢复。第一压缩帧必须只有 header 一行，事件分批写入后续独立校验帧；已存在系统节点但 header 与事件合在首帧的文件，仅重排压缩帧，不改任何行。物理帧格式与逻辑事件均校验通过后才发布。原生 Claude/Codex 转写文件不作任何修改。

原生历史按实际记录的消息、工具和结束时间生成事件。Codex 的逐回合 token 取 rollout 中的计数，Claude 的 usage 按消息 ID 去重；缓存与普通输入 token 分开。没有测量值时不编造零计数，没有 token 到达时间时不编造流速或时间间隔。

DSH 里新发的图片通过 `attachments.readImage` 验证，再把宿主图片路径交给 OAR 的 `prompt` / `steer` 图片参数；非文件附件后端会先写一份私有持久图片。图片单独发送也可用，读取失败拒绝整条消息，不悄悄只发文字。

Properties 显示 harness 原生 ID，并复制 `claude --resume <id>` 或 `codex resume <id>`。它与内部的 `dsh:<id>` 分开；尚无原生身份的 DSH 会话只显示 DSH ID，不编造恢复命令。属性行的 Agent logo 与状态、优先级、日期图标共用 16 px 容器和文字起点；列表与菜单头像继续使用原来的尺寸。

Delete 事项会停止并持久归档关联 DSH 会话，在 `links.json` 标记移除，避免旧 DSH 副本及待回答事项采集自动恢复事项。原生 Claude/Codex 会话仍在会话管理中供搜索、预览和手动重新导入；重新导入创建新 DSH 副本，只有显式接管才新建事项。DSH 公开 API 不支持物理删除会话日志；原生 Claude/Codex 文件也保留。其他事项共享的会话不清理。

## 嘟嘟：看电脑上已有的会话，搜索，加载进 DSH

侧边栏的全局面板里有「嘟嘟」（用 Dudu 自己的 logo，插件列表里的 `dudu` 也是同一个）。点开是一屏总览，没有标题和说明文字：

```
[搜索会话]  [索引 N / M]  全部 Claude ChatGPT  刷新                        手机已连接
用量（Claude 5 小时、每周）          正在运行（忙的、刚完成的、空闲只计数）
Token（7 天的柱，今天，7 天）
最近（8 条，一条一行）                                                       全部 N
```

一搜索，整页就是搜索结果；清空搜索回到总览。会话一行里有供应商、标题、目录、时间和按钮（**加载到 DSH**，已在 DSH
里的是"打开"）；点一行展开，能看到第一条提示、目录、会话 ID 和"复制恢复命令"（`cd <目录> && claude --resume <id>`
或 `codex resume <id>`）。

- **用量**：问 harness 自己（OAR 的 `accountUsage`，Claude 是让 `claude --safe-mode` 报 `get_usage`，不碰凭据）：5 小时、
  每周、用过的按模型窗口，和重置时间，两分钟读一次。这台电脑的 Codex 登录方式读不了限额，所以 ChatGPT 不显示；读不了的
  harness 一律不占位置。
- **Token**：Claude 读转写里每条消息的 usage（输入、输出、缓存都算，一条消息只算一次，子 agent 的转写也算），按本地日期；
  ChatGPT 用 Codex 自己报的每日总数（`account/usage/read`）。**没有美元数**：Claude 只在会话结束时记一个总花费，没法按天拆，
  也没法由 token 反推价格（拿 `cost-state` 做过线性拟合，对不上），要美元数得有一张价格表。
- **正在运行**：Claude 自己登记着在跑的进程（`~/.claude/sessions`，有忙/空闲、从什么时候起、目录），所以终端里的和 DSH
  里的都是准的；DSH 自己启动的 Codex 会话也算。终端里的 Codex 没有这样的登记，读不到。忙的和 10 分钟内刚完成的各占一行，
  其余空闲的只数个数，点"展开"才列出。点一行，如果它已经在 DSH 里就打开那个会话，在终端里的不动它。
- **手机**：已配对的手机最近 3 分钟内有过请求就是"已连接"，否则"未连接"，不数台数；`dsh web` 没有手机控制，就不显示。

- **会话从哪来**：OAR 没有列会话的接口，所以读 harness 自己的存储，都放在 `host/providers/native/`。Claude 读
  `~/.claude/projects/*/*.jsonl`，只读每个文件的头和尾（转写可以到几百 MB，里面大部分是请求内容）来取标题、目录和
  第一条提示，标题的优先级是自己改的名、Claude 生成的标题、第一条话；Codex 用 `codex app-server` 的 `thread/list`
  （`modelProviders: []` 才是"不过滤"，加 `useStateDbOnly`），和 `codex resume` 看到的一致，子 agent 不列出。
- **搜索**：标题、第一条提示、目录、分支、会话 ID 马上能搜。对话内容在后台读进内存（这台电脑上所有 Claude 对话的文字
  一共十几 MB，读一遍几秒），读完就能按内容搜，结果带命中的片段；读的时候搜索框旁边显示"索引 N / M"。内容只在内存
  里，不写任何文件。每个词都要找到，标题里的词比别处的分量大。
- **加载**：宿主把对话读成"轮 → 步 → 工具调用和结果"（Claude 按 `parentUuid` 处理回退重发的分支，Codex 用
  `thread/read` 的 items，工具调用和结果用实时转写同一份代码读），生成 DSH 自己会写的那些事件，用 DSH 的
  `sessionPersistence` 写进去，再在会话所在目录建（或沿用）工作区。页面随后调 `sessions.refresh`，等原会话 ID
  进入列表，再用 `uiWorkspace.openSession` 打开：历史、工具卡片、原始时间都在。不能使用 `sessions.create` 打开已有会话，
  Desktop 0.2.1-rc.5 会为非空白记录另建空白会话（2026-11-02 修正并加入真实运行时回归）。助手消息里带着 harness
  自己的会话 id（`replayState`），所以在 DSH 里接着发消息就是 `resume` 同一个 Claude / Codex 会话，原会话文件里会多出
  新的一轮，终端里 `claude --resume` / `codex resume` 照样能接着聊。
- **记住放在哪了**：`<DSH_HOME>/dudu/links.json`（权限 600）记着"哪个 harness 会话在哪个 DSH 会话里"。从嘟嘟加载的、
  以及在 DSH 里直接新建的 Claude / ChatGPT 会话都记。关联文件已不存在时失效，可以再加载；显式 Delete 事项留下的移除标记则阻止自动重新导入。
- **验证**：这台电脑上的 365 个真实会话（301 个 Claude、64 个 Codex）都读出来、生成日志，用 DSH 自己读存储时的校验函数
  检查：321 个通过（共 12,025 轮），43 个没有可加载的对话（空会话或没记目录）。真实 DSH 界面里验证过：Web 运行时
  （0.2.0-rc.2）和 Desktop 自带运行时（0.2.1-rc.3）都加载过 Claude 和 ChatGPT 的会话，历史和工具卡片和原生的一样，在 DSH
  里问"之前说的暗号是什么"，两边都答对了，原会话里追加了这一轮。
- **手机上**：没有嘟嘟页（导航里隐藏，页面只在 DSH 自己的窗口里注册）。
- **大会话不整段读进内存（2026-11-17）**：DSH 的宿主进程两周内因 JavaScript 堆耗尽崩过 4 次（堆涨到 3.2–3.6 GB，最近一次只撑了 4.4 小时）。这台电脑上有 1 GB 级的 Codex 会话，`thread/read` 带全部 turns 要回 100 MB 的 JSON，宿主读成字符串再解析，一次峰值约 540 MB 堆，同步和搜索又会反复读它。现在：
  - 一次回答超过 64 MB（`MAX_ANSWER_BYTES`）就丢掉并停掉 app-server，不再放进宿主的堆；一批读取会换新 app-server 继续。
  - 后台的读（搜索索引、预览、同步）遇到 rollout 超过 128 MB（压缩的按 6 倍算）的 Codex 线程，只读最新 40 轮：先 `thread/read` 不带 turns，再用 Codex 自己提供的 `thread/turns/list`（倒序、`itemsView: full`，每页 10 轮），最新 40 轮的堆峰值约 15 MB、0.3 秒。历史带 `partial`：同步只在它和 DSH 已有的末尾对得上时追加新轮（`nativeUpdates` 从 DSH 末尾开始匹配，因为开头的 "go on" 会匹配到更早的同一句），不拿它做修复重建；人主动点"加载"仍读全部。
  - 超过 128 MB 的会话，后台同步最多每 10 分钟读一次；别的会话读一次花多久，就至少隔它的 30 倍（打开着的会话 6 倍，最多 5 分钟）再读。搜索索引的重读间隔随转写大小拉长（每 MB 1.5 秒，5 分钟到半小时）。
  - 历史超过 600 万字符就不留着复用（读一次几秒，留着占几百 MB），其余仍留 2 分钟。
  - 面板每 5 秒和 15 秒要同步一次，过去一个已找不到原会话的关联会话每次都会触发一次"强制重新列出"（起 Codex 进程，并清掉"读不了"的记号、把所有变过的会话重读一遍），"读不了就不再自动重试"因此形同虚设，崩溃日志里全是它。现在找不到的会话最多每 2 分钟在新列表里找一次，而且不清失败记号（只有人点刷新才清）；Codex 的会话列表最多每 60 秒问一次；同一个失败原因的日志每个会话 10 分钟说一次。
  - 宿主堆超过 2 GB 后，日志每 10 分钟最多一行 `[dudu] The host holds … MB of heap (limit … MB). Native sessions keep …`，写出这里留着多少历史和摘要：DSH 的崩溃报告只留日志最后几行，从来没说过是什么占着内存。
- **限制**：工具结果超过 256 KB 的被截断；图片读不到时显示标记；Claude 的 `/compact` 摘要不显示；没有得到回答、也没有结束信号的输入仍可查看，
  不伪造已完成回答；尚无结果的工具等结果写入后才显示。非常长的
  Codex 线程读取可能要几分钟，建索引时超过 25 秒的会跳过，不影响加载；目录已经不存在的会话不能加载；搜索只搜标题、目录和
  对话文字，不搜工具输出。

## 访问模式

OAR 没有审批回复通道；Codex 的审批策略仍为 never。2026-11-03–04 起，Claude 改为使用原生权限评估，
`--permission-prompts none` 仅拒绝需要人工回复的调用，不再默认绕过权限。DSH 不会弹出 harness 的审批和提问。

| DSH 访问模式 | Claude | Codex |
| --- | --- | --- |
| 只读 | 原生 dontAsk，且不给 Bash、Edit、Write 等会写的工具 | 只读沙箱 |
| 工作区内修改 / 未指定 | 继承当前目录下 Claude 自己的权限设置 | 工作区可写沙箱 |
| 自动 | 原生 auto | 工作区可写沙箱 |
| 完全访问 | 原生 bypassPermissions | 完全访问 |

完全访问下什么都不拦、什么都不问（2026-12-29，0.7.2）。Claude 的 bypassPermissions 仍保留自己的安全检查：命令里有它解析不了的写法
（如 zsh 的 `${(f)F}`），或 `rm` 的路径是可能为空的变量，都会来询问。0.7.0 接入提问卡片后，这些询问改为发给 OAR，OAR 一律拒绝并回复
“OAR answers questions only…”；0.7.2 起在完全访问下一律同意。用户自己在 Claude 设置里写的 ask 规则和 hook 的询问仍然拒绝；其他访问模式不变。

Pi 没有沙盒：只读是去掉 bash、edit、write，其他模式不限制。2026-11-19 接的九家（Grok、Kimi、OpenCode、Antigravity、CodeBuddy、
Devin、Factory、Qwen、Qoder）连可验证的禁用工具通道都没有：只读模式下不启动并说明原因，其他模式不限制（见上面 2026-11-19 一节）。

### Claude 默认模型、思考等级和 lark-cli（2026-11-03–04）

本机 Claude 2.1.317 的配置回读为 `model: sonnet`、`effort: xhigh`、`permissions.defaultMode: auto`。
此前分配逻辑默认强制只读，移除了 Bash；同时优先选字面名为 `default` 的模型，而目录将未提供的
思考等级填为 Medium。OAR 自身又固定带 `--dangerously-skip-permissions`，因此仅放回 Bash 并不等于恢复原生 Auto。

现在由仓库内的 OAR 通过 `get_settings` 回读实际启动目录的配置，不发送模型请求。目录按原生默认模型排序，
保留实际的默认思考等级和逐模型设置，`default` 等别名也使用同一解析模型的等级。分配与自动派工未命中
主人明确的访问规则时，Claude 使用这套默认值；模型输出不能自行要求跳过权限。ASSIGN.md 明确的只读等规则仍优先。
DSH 的“工作区可写”是宿主权限范围，Claude 在该范围对应的执行路径中继承原生权限；界面此处仍显示 DSH 的名称，
没有将 DSH 的全局 Auto 注册为一个无检查的占位。原生 Auto 是否启用仍由 Claude 的本机配置和原生策略决定。

旧事项会话只有在日志能确认它由嘟嘟以初始 `read-only` / `default` 创建，且相应的最近一次选择仍位于
第一条真实用户消息之前时，恢复流程才修正这些默认值。后续手动权限、模型与思考等级、显式规则、正在工作的会话均保留；
没有启动日志的导入会话不迁移。修正不发送任务、不增加进展、不改变事项工作流状态。

本机 `lark-cli --version` 可直接运行，版本 1.0.96，因此本次有证据的故障在于 Bash 被默认只读移除，
不是 CLI 没有安装。隔离的真实 Claude / OAR 已从实际 init 帧确认 `permissionMode: auto`，
请求模型为 Sonnet 5.5、effort 为 xhigh；真实 DSH 中也已执行无副作用的 `lark-cli --version`。
未用正式飞书账号发消息、修改其权限设置或执行写操作。具体飞书操作仍取决于原生权限、登录和 scope。

2026-11-04 的定向用例经分别复跑通过：真实 Claude / OAR 配置回读与 Auto init 帧、DSH 中实际执行
`lark-cli --version`、关闭后重开模型菜单仍勾选 Xhigh、显式只读仍不提供 Bash、启动阶段 / 等模型 / 工具运行时停止，
以及停止后复用同一原生会话。已查看 `.local/claude-defaults-nov04/effort-menu.png`。
日志在 `.local/pet-title-claude-nov04-unit.log`、`pet-title-claude-nov04-adapters.log`、
`claude-menu-bubble-nov04-e2e.log`、`pet-claude-nov04-e2e.log` 与 `claude-defaults-stop-nov03-e2e.log`。
这不代表所有环境的停止都在 200ms 内完成。

最终源码已经官方更新脚本打包；脚本在安装前命中 DSH 内部任务的热更新保护，正式 Desktop 仍运行旧构建。
因此旧会话默认值修正尚未在正式实例执行。最新打包 / 运行指纹与外部终端更新步骤见
[assistant.md](assistant.md) 的本批最终验证记录。未绕过保护或重启 Desktop。

Claude 的"工作区内修改"并没有真正的沙箱，这是和 Codex 的差别。Claude 想问用户问题的工具（AskUserQuestion）在只读会话里仍关掉，其他会话从 2026-12-28 起可用；
harness 对宿主发出的其他请求，本轮会以明确的错误结束，不会一直挂着。

## 已知限制

- 每轮启动一个 harness 进程，轮末结束。原生子智能体研究仍在运行时会延后轮末释放，直到实际结束、失败或主人停止；
  非智能体的后台 shell / MCP 任务不会单独延长进程生命，它们仍可能在轮末随进程结束。
- 你在 harness 工作时发的消息，DSH 的"排队发送"会把它当成下一轮，下一轮 resume 同一个会话。真正的"引导"
  （写进正在跑的 turn）Codex 当场生效；Claude 会把它排在当前 turn 之后单独答一轮，所以这一轮会等它答完再结束。
- Codex 偶尔不把某条命令当作工具项上报（见过被只读沙箱拦下的命令），这时 DSH 里只有文字，没有工具卡片。
- harness 的工具结果超过 256 KB 会被截断。
- 会话头部仍显示 DSH 的"标准模式"，对 harness 会话没有意义，没去改 DSH 的标题栏。
- 供应商下拉框的选择会成为之后新会话的默认值（DSH 自己保存模型选择的方式）。
- Claude 调用没登记过的工具（比如 MCP 工具）时，DSH 里会多一条"工具已添加"的记录，之后同名工具不再出现。
- 手机端没有供应商下拉框和供应商设置栏。

## Orca 是怎么做的（调研结论）

Orca 有两套：终端那套是用 PTY 加 shell 包装、全局 hook 脚本和标题扫描来感知 agent 状态，脆弱也重（也是你现在在用的）；
另一套实验性的结构化聊天用 Claude Agent SDK 和 `codex app-server`，只列出 Claude 和 Codex。它的"聊天转终端"
其实是 fork 一份会话，因为同一时刻只能有一个写者；hook 写在全局配置文件里，会漂移（GH#16771、#28076）；SDK 会话
同样被 `claude --resume` 列表隐藏（GH#28322）。这里的做法是直接在 DSH 里显示 harness 自己的会话，不加 hook，
不动全局配置。

嘟嘟页参考的是 Orca 的 AI Vault（会话库）：一行里放标题、目录、分支、时间，搜索结果带命中的片段，内容索引在后台建、页面
说明进度。会话目录、完整对话文字和有序预览消息保存在插件自己的 SQLite，写入和查询在工作线程执行；重启先用缓存，
后台按来源版本更新，预览每页读 20 条消息。旧的搜索缓存需补一次消息顺序，不再每次打开都读原始记录。同步条件、
节流和迁移见 [assistant.md 的会话管理](assistant.md#会话管理)。工具结果、思考和图片字节不进这份文字缓存。
Orca 的删除、拖进终端、跨主机这些没有做。

## 新增的界面文字（需要审核）

- 供应商下拉框：按钮的无障碍名称 `供应商，当前 X`；X 来自 DeepSeek / Claude / ChatGPT。
- 设置栏目名：`供应商`；栏内：`状态`、`可用`/`未找到`/`版本不受支持`/`无法运行`、`启用`、`可执行文件路径`、
  输入框提示 `留空则自动查找`、`保存`、`已保存`、`重新检测`、读取中的 `正在读取…`。
- 会话里的错误（英文，直接显示在"本轮运行失败"里）：`Claude is not logged in. Run \`claude\` in a terminal and sign in.`、
  `ChatGPT is not logged in. Run \`codex login\` in a terminal.`、`This Claude Code session is open in another process
  (pid N). Close it there first.`、`<Claude|ChatGPT> asked for something DSH cannot answer here (…)`、
  `… exited (code) before the turn finished.`、`The turn was interrupted.`、`The session's folder is not available: …`、
  `Could not start …`、`… did not take the message: …`。
- 工具结果被截断时末尾的 `… (output truncated)`。
- 嘟嘟页（侧边栏入口「嘟嘟」由你提供）：搜索框提示和无障碍名称 `搜索会话`；`索引 N / M`；筛选 `全部` / `Claude` / `ChatGPT`
  （分组的无障碍名称 `筛选`）；`刷新`；`手机已连接` / `手机未连接`；卡片名 `用量`、`Token`、`正在运行`、`最近`；用量里的
  `5 小时`、`每周`、`<模型> 每周`、`16:59 重置`、`周二 01:59`、`已限流`、`需要登录`、`无法读取`；Token 的 `今天`、`7 天`；
  运行里的 `N 忙`、`忙 12 分钟`、`3 分钟前完成`、`刚刚完成`、`空闲 N 小时`、`另有 N 个空闲`、`展开` / `收起`、`没有在运行的会话`；
  会话行的 `加载到 DSH` / `加载中…` / `打开`、展开后的 `目录：`、`会话 ID：`、`复制恢复命令` / `已复制`；
  `全部 N`、`没有会话`、`没有匹配的会话`、`读取会话失败：…`、卡片读取中的 `…`。
- 加载失败时显示在那一行下面的英文：`That harness is not available. Check Settings > 供应商.`、`This DSH cannot store a loaded
  session.`、`That session is no longer on this computer.`、`The session does not say which folder it ran in.`、
  `The session has no conversation to load.`、`The session's folder is not available: …`。
- 2026-11-19 九个新供应商（待审）：
  - 名字（下拉框、设置、智能体列表里都用）：`Grok`、`Kimi`、`OpenCode`、`Antigravity`、`CodeBuddy`、`Devin`、`Factory`、`Qwen`、`Qoder`。
    OAR 自己的叫法是 Grok Build、Kimi Code、CodeBuddy Code、Factory Droid、Qwen Code，这里取了短的。
  - 只读模式下的错误：`<名字> cannot be kept read-only. Choose another access mode to use it.`
  - 设置页折叠行：`未找到 N` / `Not found N`，用的是已有的状态词加数量，没有新词（主人 2026-11-19 看过设计稿后选的方案 C）。
  - 没登录时接在 `<名字> is not logged in.` 后面的提示：``Run `grok login` in a terminal.``、``Run `kimi login` in a terminal.``、
    ``Run `opencode auth login` in a terminal.``、``Run `agy` in a terminal and sign in.``、``Run `codebuddy` in a terminal and sign in.``、
    ``Run `devin auth login` in a terminal.``、``Run `droid` in a terminal and sign in.``、``Run `qwen` in a terminal and sign in.``、
    ``Run `qodercli login` in a terminal.``
  - 工具卡片的标题沿用 Claude、Pi 驱动已有的词（`Read`、`Edit`、`Write`、`Search`、`Search the web:`、`Fetch`、`Subagent:`），没有新词。

## 验证

`npm test` 覆盖归一化、模式映射、安装探测、模型列表、生命周期（用 OAR 自带的脚本化 runtime）、设置页和镜像工具。
没有单元测试能替代的部分是用真实的 CLI 和真实的 DSH 界面跑过：Claude（Haiku 5.5）和 Codex 各完成工具调用、
停止、DSH 重启后接着聊、排队消息；终端的 `claude --resume` 选择器和 `thread/list` 里能看到这些会话；
DSH 的 Web 运行时（0.2.0-rc.2）和 Desktop 自带的运行时（0.2.1-rc.3）都试过。

## 2026-11-02：会话观察与 Agent 状态

发现、搜索、预览或导入已有 Claude、Codex 会话只读取内容，不自动创建事项。只有显式 Take over 才创建并绑定 issue；此前误收的事项不自动删除。已接管的原生会话与 DSH 副本按真实事件时间合并，DSH 的实时工作和待答请求优先；TUI 中更新的会话可以覆盖旧的 DSH 停止记录，之后更新的 DSH 事件又可覆盖旧的 TUI 记录。读取和采用会话不更新活动时间。

工作生命周期是 Idle、Working、Blocked（2026-11-03 起不再有 Done），独立于 issue 的 In Review、确认问题和提醒推迟。`turn/end` 一提交就结束 Working，不等后续的 running=false；正常结束、实际提问、授权和错误都是 Blocked（轮到主人了），主动停止是 Idle。DSH 侧栏保留 14px Agent Logo，右下角复用 Issues 的状态组件；未知供应商保持宿主原有展示。已阅读完成通知不会把 Blocked 改成 Idle。历史结束结果走 DSH 标准会话投影，原生状态按挂载行的 ID 批量读取，不反复扫描所有完整记录。

本次使用 Desktop 自带 CLI 的隔离 web 完成分配、提问、授权、失败恢复、停止、侧栏四种标记、原生会话发现/预览/导入/接管和小组件检查；ego-browser 另看了真实侧栏、工作中的 Logo 和平滑后的 ChatGPT SVG。热更新测试验证前后端同时切换、同一 DSH PID、同一浏览器文档、保留事项与布局。测试重打 tar 包时禁用 macOS AppleDouble 元数据，避免安装多出 `._` 文件而导致精确指纹不同。后端重载仍会释放供应商，未实现进行中 harness 轮次的保留。

正式会话中两次 `NO_ADAPTER` 已核对为当前 Codex 轮次自行执行 `desktop:update` 后发生：热更新撤下承载自己的供应商，下一步请求找不到适配器。更新脚本现在在安装与触发重载前检查调用进程的祖先链；默认热更新从 Desktop 的工作进程内发起时明确拒绝，已打好的包保留。应等任务结束后从外部终端更新；这项检查不表示外部终端热更能保留其他运行中的 harness。

## 2026-11-08：会话读取失败与预览诊断

原生与 DSH 会话索引在当前进程内停止自动重试失败的记录，只有显式刷新才重新尝试；进程重启会重新建立内存中的失败集合。Codex 目录含有已知 rollout 路径时，后台索引及冷预览检查该路径和同名 `.zst` 文件，由官方 app-server 读取内容。目录里的 `.jsonl` 路径在压缩后仍可能保持不变，不能只检查原路径就认定文件丢失。两种文件都不存在才直接失败。不会因此删除原生目录记录或修改会话。索引失败计数只包含没有可检索正文的记录，已有正文不会因刷新或补齐预览失败而被算成无法检索。

搜索与预览共用有序消息缓存，预览优先从插件 SQLite 分页读取，冷缓存才只读来源并补齐。`<状态目录>/diagnostics/sessions.jsonl` 持久化索引失败及预览来源、耗时、消息数和失败类别；不保存正文、路径、搜索词、凭据或上游错误原文。权限 `0600`，每份最多 256 KiB，保留当前与上一份；写入异步且有界。这里的本地诊断不进入 DSH 会话历史或模型输入。

同日只读排查 DUD-9 的引用显示：模型正文含有 `U+E200 cite U+E202 turn…view… U+E201` 这种网页来源引用标记，链接与引用 ID 仍在该会话前面的搜索工具结果中。嘟嘟弹窗复用 DSH 的 `conversation.content`，宿主的 MarkdownText 没有这套引用语法的解析，因而显示私用区字符和引用 ID。本次只确认此渲染缺口，没有改写历史正文、删掉来源引用或替换宿主聊天渲染器。

## 2026-11-12：子智能体 token 分项统计

正式会话中的四个 Claude 子任务在原生日志中都有真实用量，但 DSH 子会话没有任何用量记录，
宿主的 `tokenUsage` 投影因而一直是初始化的零。此前 `teams.mjs` 为避免重复累计而直接过滤了
所有子任务用量；OAR 0.92.0 的 Claude 投影又只提供回合结束时的会话总量，没有可信的子任务累计分项。

现在 Claude 的分项由 `native/claude-child-usage.mjs` 只读原生 `subagents/agent-<id>.jsonl`。
只接受已观察到的会话、任务 ID，在 Claude 自己的 projects 目录定位文件，不使用任务通知提供的路径。
按消息 ID 合并重复的内容块，只计完整模型响应的最终用量，忽略流式起始样本和 synthetic 消息。
首次读取后只消费追加的字节；请求大块无需保留，未完成的 JSONL 尾部等待后续原生活动。
没有新增轮询、模型请求或原生协议实现。Codex 直接使用其子线程的 OAR 用量事件。

两种来源都以 DSH 已保存的子会话用量为基线，只写入新产生的差额；重复、延迟通知不降低基线，
再次运行、重新观察或恢复已有子会话不重复累计。先采集用量再关闭子任务，最后一份计数与结束事件
同帧时也保留；适配器在返回失败前保留已经收到的用量。子会话重复使用未列入工具清单的工具时不再重复注册
同名镜像工具，避免此前 `ToolSearch` 重复注册令观察会话提前失败。

沿用 DSH 既有的用量事件及显示，不增加界面文字。根会话的统计仍由原生接口决定，不把这些分项再次
相加到它上面。没有原生数据就不估算；已结束且未被再次观察的历史子任务不自动回填或启动观察回合。

验证：四项直接相关的单元用例通过，覆盖重复消息、增量与半行追加、无效路径、恢复去重、父子归属、
终止同帧及失败保留用量。只读对照截图中四份原生日志，新读取器的结果与按消息 ID 独立计算的结果逐项
一致，重复读取保持不变。记录在 `.local/qa/subagent-tokens-2026-11-12/`。lint、typecheck 通过；
未运行端到端或真实界面场景，未热更新正式 Desktop。界面的补验应是在隔离 DSH 中打开真实子智能体
下拉列表，核对活动过程中增长、结束后保留及恢复后不重复；本轮没有执行该场景。
