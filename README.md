# AgyDex

**中文** · [English](public/README.en.md) · [委派机制与使用约束](public/delegation.md)

AgyDex 让 Windows 上的 **Antigravity 和 Codex 双向协作**，复用本机已登录的官方客户端。你可以按模型特长或可用额度自由分工，随时调整；你正在对话的一端是**委派方**，接手干活的另一端是**执行方**。

## 🤝 能做什么

| 协作方向（委派方 → 执行方） | 常见用途 | 安全边界 |
| :--- | :--- | :--- |
| **Antigravity → Codex** | 问答、分析代码、出方案、审查代码/文档；内置 `sub-codex` 独立盲审；授权后改代码并跑针对性测试。 | 默认只读；改代码和跑测试须经你明确授权，默认先改独立副本。 |
| **Codex → Antigravity** | 问答、分析代码、设计方案、交叉审查；授权后同样可改代码或做针对性验证。 | 默认只读；自动拦截 `.env*`、私钥、凭据及项目外访问；改代码和验证同样须明确授权且默认先改副本。 |

## 💬 怎么使用

不用记任何工具名或参数，直接在 **Antigravity** 或 **Codex** 对话框里说清**「谁来做、能改哪里、做到什么程度算完成」**即可：

| 场景 | 可以直接这样说 |
| :--- | :--- |
| **设计与实现分工** | 你先确定接口方案，让 Codex 在副本里实现并跑相关单测。先给我看差异，暂不合入。 |
| **允许直接改项目** | 允许 AGY 直接修改当前项目的导出模块并做针对性验证，其他模块别动，全量测试由你负责。 |
| **独立只读盲审** | 让 `sub-codex` 独立检查这次改动，只列有证据的问题和复现条件，不要改文件。 |
| **文档与纯文本** | 让 AGY 润色这篇版本说明，保留所有日期、金额和链接，返回完整正文。 |
| **中途调整分工** | 后续步骤由你接手，先核对已完成的改动，沿用仍然有效的验证结果。 |
| **管理会话与面板** | 打开 AgyDex 控制面板 / 重置当前项目的 Codex 委派会话 / 用高推理强度做一次临时评审。 |

> 想了解权限边界、多步验收、会话隔离、长任务等待与限流接管规则，请参阅 [委派机制与使用约束](public/delegation.md)。

## ✨ 核心特点

- **每轮说明可用工具**。桥接自动告诉执行方可以怎样查找、修改和验证文件。AGY 的 `implement` 仅用原生文件工具，命令检查留给委派方。Codex 可在沙箱内用只读命令搜索。

- **按需分工、统一把关**：委派方负责整理目标与验收标准，多步任务简报进度并最终验收；执行方遇限流或额度耗尽时，委派方可在原授权内接续已有成果。
- **上下文延续且严格隔离**：同一主对话可连续追问并自动按需读取项目规范；切换主对话或权限范围时自动隔离，互不串台。
- **后台等待与防重恢复**：异步作业默认最多运行 20 分钟。长任务默认省略 `initialWaitMs`，由桥接等待。Codex 调 AGY 每轮最多等 290 秒，反向为 170 秒，提前完成立即返回。运行中回执的 `hostGuidance` 提醒主机按 `nextAction` 续等，减少查进度和重复实施。回执丢失时凭原任务编号恢复。客户端有更短的超时时限时可缩短等待。
- **零依赖开箱即用**：只需 Node.js `>= 22.14.0`，无需 `npm install`，两条命令完成体检与双端配置。
- **本地控制面板**：可视化查看双端委派子对话、实时运行状态、模型与上下文用量，随时管理配置与会话绑定。

![本地控制面板 - 委派子对话](public/dashboard-transcripts.png)

## 🚀 快速开始

### 1. 准备工作

- **系统**：Windows 10 / 11
- **Node.js**：`22.14.0` 或更高版本
- **官方 CLI**：本机已安装并登录官方 **Codex CLI**（ChatGPT 登录）和/或 **Antigravity CLI（`agy`）**
- **Git（可选）**：安装后可在续聊时自动附带最新改动摘要，未安装不影响正常使用

### 2. 下载并安装

前往 [GitHub Releases](https://github.com/zx311/agydex/releases/latest) 下载最新的 Windows 安装包 `agydex-vX.Y.Z-windows.zip`（不是底部的 `Source code` 压缩包）并解压。在解压目录打开 PowerShell，依次运行：

```powershell
node setup.mjs doctor
node setup.mjs init
```

看到检查通过后，**重新打开 Codex 和 Antigravity** 即可开始使用。

> 配置文件与会话数据保存在 `%LOCALAPPDATA%\AgyDex\config.local.json`。安装时会自动锁定当前 Node 22+ 路径，之后用 `nvm` 切换 Node 版本也不影响使用。

## 🖥️ 本地控制面板

首次发起协作时，AgyDex 会自动给出一个本地控制面板链接，你也可以随时在对话里说「打开 AgyDex 控制面板」。

| 功能页 | 你可以做什么 |
| :--- | :--- |
| **委派子对话** | 查看双端完整协作记录、实时运行状态、使用的模型、推理强度和上下文用量。 |
| **配置设置** | 切换双端默认模型与推理强度、调整面板打开方式、编辑跨项目个人偏好。 |
| **会话绑定** | 查看各项目的续聊绑定，一键重置某个项目的对话上下文。 |
| **环境与版本** | 查看当前版本、检查更新并一键更新（支持发行版与源码 Git 安装）、排查环境问题和清理残留锁。 |
| **运行日志** | 查看调用时间与状态（只记元数据，**不记录对话正文**）。 |

**模型选择**　默认跟随官方客户端。Codex 可分别选择模型和推理强度，Antigravity 直接选择 `agy models` 列出的完整选项。配置页打开时会检查模型列表，加载失败后自动重试。点击「刷新模型列表」会保留你的选择。选择带强度的 AGY 模型后，请使用该选项自带的强度。若自动模型不支持调整强度，请清除旧的强度设置。要取消全局指定，请点击「恢复自动选择」并保存。已有会话的单独覆盖仍然优先。

## 🔒 隐私与安全

- **本地桥接、仅本机监听**：桥接服务在本机运行，面板只监听 `127.0.0.1`（委派任务与相关文件仍会由目标官方客户端发往对应模型服务）。
- **不碰登录凭据**：绝不读取或透传 `OPENAI_API_KEY`、`GOOGLE_API_KEY` 等密钥环境变量，也不拷贝账号凭据文件。
- **路径校验与沙箱隔离**：桥接层校验传入路径并拦截敏感文件；AGY 端带有运行期守卫，Codex 端运行期读取由其自身沙箱控制。
- **不存对话正文**：桥接日志与绑定文件只保留时间、状态等元数据，不保存提问与回答正文。

## 🔄 更新、回滚与卸载

在控制面板的「设置 → 环境与版本」点击「检查更新」，发现新版本后可直接点击 **「一键更新」**（发行版自动校验官方 Ed25519 签名包，源码 Git 安装自动执行安全 `git pull --ff-only` 并同步 AGY 插件；完成后重启 Codex、Antigravity 与独立控制面板生效）。

通过 Release 安装包部署的用户，也可以在 PowerShell 中手动操作（执行更新或回滚前，请先退出 Codex、Antigravity 和独立控制面板；源码安装用户可直接在仓库目录执行 `git pull`）：

```powershell
$agydex = Join-Path $env:LOCALAPPDATA 'AgyDex\install\launcher.mjs'

# 查看当前版本 / 检查更新
node --experimental-strip-types $agydex setup version
node --experimental-strip-types $agydex setup update

# 安装更新（自动校验签名，完成后重新打开两端客户端）
node --experimental-strip-types $agydex setup update --apply

# 回滚到上一个版本
node --experimental-strip-types $agydex setup rollback

# 卸载双端集成
node --experimental-strip-types $agydex setup uninstall

# 手动打开控制面板
node --experimental-strip-types $agydex dashboard
```

## ❓ 常见问题

**1. 重开对话后，之前的控制面板页面显示断开了？**

控制面板会随当前对话一起关闭。在新对话里说一句「打开 AgyDex 控制面板」，或在 PowerShell 中手动启动即可：

```powershell
$agydex = Join-Path $env:LOCALAPPDATA 'AgyDex\install\launcher.mjs'
node --experimental-strip-types $agydex dashboard
```

（如果是从源码目录安装，直接在项目目录运行 `node dashboard.mjs` 即可。）

**2. 在 Windows 上让 Codex 改代码时提示沙箱或权限错误？**

通常是项目文件夹的所有者不是当前登录用户。用管理员权限打开 PowerShell，把目录所有权归还给当前用户即可：

```powershell
icacls "<项目目录>" /setowner "<你的用户名>" /T /C
icacls "<项目目录>" /reset /T /C
```

Windows 离线沙箱可能限制访问本机回环地址。依赖本机服务的测试可交由委派方在宿主机运行。

**3. 想单独为 Codex `app-server` 配一个干净目录怎么做？**

平时保持默认即可。如有需要，可在控制面板「配置设置」点击「配置独立目录并登录」，或运行 `node setup.mjs app-server` 按提示完成。

## 🛠️ 开发者与源码运行

从源码目录直接安装、打开面板或运行全量离线测试（纯本地模拟，**0 模型额度**）：

```powershell
node setup.mjs init
node dashboard.mjs
npm test
```

## 📄 开源协议

本项目基于 [MIT License](LICENSE) 开源。
