<div align="center">

<img src="docs/images/logo-wide.png" width="300" alt="Dudu">

### 基于 DSH 的多智能体高效协作助手

[![License: MIT](https://img.shields.io/badge/license-MIT-green?style=flat-square)](LICENSE) ![version](https://img.shields.io/npm/v/dsh-dudu/latest?style=flat-square&label=version&color=orange) ![Node.js](https://img.shields.io/badge/node-%E2%89%A5%2024-339933?style=flat-square&logo=node.js&logoColor=white) [![DeepSeek Harness 0.2.1 ～ 0.3.x](https://img.shields.io/badge/DeepSeek%20Harness-0.2.1%20%EF%BD%9E%200.3.x-4D6BFE?style=flat-square)](docs/dsh-compatibility.md)

[功能介绍](#功能介绍) • [设计理念](#设计理念) • [开发指南](#开发指南) • **简体中文** · [English](README.en.md)

</div>

Dudu 是基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 开发的多智能体协作工作台，可以在 DSH 的「添加插件」中输入 dsh-dudu 快速安装。

<div align="center">
    <img src="docs/images/hero.zh-CN.png" width="900" alt="Dudu 在 DSH Desktop 里：左边是各个事项的对话和打开的一段对话，右上是收件箱，右下是办公室">
</div>

Dudu 支持手机端管理，iOS 在 [App Store](https://apps.apple.com/cn/app/dudu-%E5%A4%9A%E6%99%BA%E8%83%BD%E4%BD%93%E5%8D%8F%E4%BD%9C%E5%8A%A9%E6%89%8B/id6833981505) 搜索「Dudu-多智能体协作助手」安装，也可以通过 [TestFlight](https://testflight.apple.com/join/TNUPd6n7) 安装最新版，安卓通过 [GitHub Release](https://github.com/weiwenhao/dudu/releases) 中的 apk 进行安装。

<div align="center">
  <img src="docs/images/phone.zh-CN.png" alt="手机 App，从左到右：会话列表；对话；收件箱；任务" width="900">
</div>

工作台主页面采用了仪表盘的形式，可以自由组合布局，并且可以开发自己的小组件。

<div align="center">
  <img src="docs/images/dashboard.zh-CN.png" alt="仪表盘的编辑状态：左边的看板用了看板布局，右边的小组件正在调整大小，蓝框和「6×4」是它的新尺寸" width="900">
</div>

## 功能介绍

- 基于 DSH 底座开发插件，可以利用 DSH 提供的所有功能和便捷性，并将 DSH 扩展至多 Agent 支持且深度集成在 GUI 中。
- 支持 Claude、Codex、Antigravity、Pi、Grok、Kimi、OpenCode、CodeBuddy、Devin、Factory、Qwen、Qoder TUI Agent，可以随时在 TUI resume 会话。
- 可以方便地导入已有的 DSH、Claude、Codex 会话。
- 通过个人助理嘟嘟，用对话的方式管理所有功能。
- 不活跃的智能体会自动**进入深度休眠，避免占用内存**。
- 以 Issue 看板为核心，进行协作和会话管理。
- 像聊天软件一样管理会话状态，简单高效且直观。
- 手机 APP 虽然是为嘟嘟开发的，但本质就是 DSH 的手机客户端。
- 收集器把你所有的信息收集到收件箱中，统一管理和分发。
- 通过定时任务，可以派任意 Agent(Pi、DSH、CC、嘟嘟等)去做任何事情，比如邮件管理、日常巡检。
- 可以在仪表盘右上角快速查看 Claude、Codex、DeepSeek 的额度。
- 仪表盘上的每个小组件都可以拖动、调整大小，也可以让嘟嘟写自己的小组件。
- 还有一个可爱的办公室，无聊的时候可以看看你的 Agent 都在干什么。

## 设计理念

Dudu 基于 [OAR](https://github.com/botiverse/oar) 将多种智能体(TUI)聚合在一个 GUI 界面中，解决多智能体管理问题。并**基于看板高效的管理任务状态，基于会话高效的管理智能体状态。**

图一就是我日常使用的工作台，我一般常驻打开的智能体会话有 30 多个，包括 Claude、Codex、DeepSeek 等，有个人项目，也有公司项目。Dudu 解决的就是这种多智能体、多任务场景下的工作效率问题。从研发出来的第一个版本开始就已经替代了我过去一直使用的 Herdr/Orca。

Dudu 不是 Grok Bot 类型的产品，在 Bot 类型产品中人类只需要和少量的 Bot 聊天就能完成大量的任务，但我认为在实际工作中能够直接和任务智能体对话比通过 Bot 转达更加准确。当然我对 AI 的使用一直都是落后一个版本的，Dudu 在后续版本中可能会逐步加入 Bot 模式。

个人智能体比如 OpenClaw、Hermes、Muse 一直非常流行，而基于 DSH 底座能够非常方便的创建个人智能体，所以我同时创建了个人智能体**嘟嘟**，这是一个和 Muse 类似的个人智能体，有着自己的记忆管理系统。嘟嘟可以操作会话看板、编写小组件、连接器、收集器、定时任务等所有功能，在未来嘟嘟将会承担更多的工作来减轻我的工作负担。

## 数据目录

| 目录 | 内容 |
| :-- | :-- |
| `~/.dsh` | DSH 的数据目录，即 `DSH_HOME` |
| `~/.dsh/dudu/home` | 嘟嘟的家目录，也是嘟嘟会话的工作目录，放它的 Markdown 文件（`AGENTS.md`、`SOUL.md`、`USER.md`、`MEMORY.md` 等）和它写的小组件（`widgets/`），可以在设置里改位置 |
| `~/.dsh/dudu/assistant/` | 嘟嘟的设置和数据库（`settings.json`、`issues.db` 等） |

## 开发指南

欢迎在 [GitHub Issues](https://github.com/weiwenhao/dudu/issues) 反馈 Bug 和建议，也欢迎提交 Pull Request。较大改动建议先通过 Issue 讨论方案。

### 开发环境

需要 Node.js 24 或更新版本、Git 和 [DSH](https://deepseek.com/harness)。构建 iOS App 还需要 Xcode 和 [XcodeGen](https://github.com/yonaskolb/XcodeGen)，构建安卓 App 还需要 Android Studio。

```sh
git clone https://github.com/weiwenhao/dudu.git
cd dudu
npm install
```

### 运行

```sh
npm run desktop:update     # 构建并安装本机 DSH Desktop 插件（仅支持 macOS）
npm run native:install     # 构建 iOS App 并安装至 iPhone
npm run android:install    # 构建安卓 App 并安装至模拟器
```

构建 iOS App 前，在 `native/ios/project.yml` 中配置开发者团队和 Bundle ID。

手动安装插件时，执行 `npm run package:desktop` 生成安装包，并在 DSH 的「添加插件」中安装 `.local/release/dsh-dudu-<版本>.tgz`。

### 测试

```sh
npm run typecheck
npm test             # 单元测试
npm run test:e2e     # 端到端测试
```

### 开发小组件

嘟嘟可在家目录的 `widgets/` 下生成 `.mjs` 小组件文件。生成的小组件显示在「编辑版面」的「添加小组件」中，格式说明参见 [WIDGETS.md](host/dudu-plugin/WIDGETS.md)。

如需发布给其他用户，可将小组件制作成 DSH 插件，参见[小组件模板](examples/dudu-widget/README.md)（英文）。

## 社区推荐

<table>
<tr>
<td width="200" align="center"><a href="https://linux.do/"><img src="docs/images/friend-linuxdo.png" height="56" alt="LINUX DO"></a></td>
<td><b><a href="https://linux.do/">LINUX DO</a></b>：「新的理想型社区」，社区文化是真诚、友善、团结、专业。</td>
</tr>
<tr>
<td width="200" align="center"><a href="https://www.v2ex.com/"><img src="docs/images/friend-v2ex.png" height="56" alt="V2EX"></a></td>
<td><b><a href="https://www.v2ex.com/">V2EX</a></b>：创意工作者的社区，讨论编程、设计、硬件、游戏等话题。</td>
</tr>
</table>
