---
description: "每道题使用一个共享工作区和攻击专家 Session 的 CTF 调度服务。"
kind: "package-reference"
---

# @deepseek-ai/dsh-ctf

[English](README.md) | 中文

## 概述

该 Host 服务把 Ze Agent 的 CTF 业务接入 DeepSeek Harness，不替换原生 Web UI。比赛模式创建一个总调度 Session，再为平台发现的每道题创建一个原生 Workspace 和一个主攻击专家 Session。主攻击专家与其所有原生 DSH 子 Agent 直接共享题目工作区根目录，不创建 worktree 或 Agent 私有目录。

## 目录

- [架构](#architecture)
- [预算调度](#budgeted-scheduling)

<a id="architecture"></a>
## 架构

```text
Competition platform adapter / 比赛平台适配器
  -> contest coordinator Session / 比赛总调度器 Session
       -> challenge A Workspace + attack expert / 题目 A 工作区 + 攻击专家 -> native subagents / 原生子 Agent
       -> challenge B Workspace + attack expert / 题目 B 工作区 + 攻击专家 -> native subagents / 原生子 Agent
```

适配器负责远端发现和生命周期请求；Host 调度器负责分配和预算，总调度 Agent 负责基于证据的复审决策；一个攻击专家只负责一道题。

<a id="budgeted-scheduling"></a>
## 预算调度

比赛模式默认并发 3 题，按未尝试优先、简单标签优先分配名额。每题首轮 5 分钟，达到时间或步数阈值只进入主 Agent 复审。复审期间保留原专家、子 Agent、工作区和远端环境，拦住新的执行步，正在执行的操作允许收尾。父子 Agent 共享步数、墙钟运行时间、模型请求计数和累计子 Agent 配额，并行执行不重复累计时间。模型重试计入请求数，不计入新的执行步。这些策略用于比赛模式，不用于独立 `/question` Session。

主 Agent 根据精简进展报告、已验证证据和剩余路线，明确选择继续、暂停或换专家。时间到期后批准继续增加 5 分钟；提前碰到步数阈值只调整步数，保留本轮剩余时间。初始间隔 60 步，随后按执行速度动态调整到 40–120 步，主 Agent 也可在此范围指定额度。每次复审要求具体下一步，“快出了”本身不构成证据。30 分钟触发深度复审，不自动关闭题目。没有固定的三次续期限制。

比赛页面的 **预算与调度** 可载入配置并 **保存并应用**。配置写入总调度工作区 `.ze-scheduler-policy.json`，优先于环境变量。运行中修改保留已消耗计数与时间，降低并发也先复审多出的题目。页面的阶段、无进展、深度复审和累计时间使用分钟，冷却与超时使用秒。保存失败保留草稿与原策略。

| 环境变量 | 默认值 | 含义 |
| --- | --- | --- |
| `ZE_CTF_CONCURRENCY` | `3` | 同时运行题目数 |
| `ZE_CTF_PHASE_SECONDS` | `300` | 首轮时间和续期时间 |
| `ZE_CTF_INITIAL_STEPS` | `60` | 首轮步数复审间隔 |
| `ZE_CTF_MIN_STEPS` | `40` | 动态步数间隔下限 |
| `ZE_CTF_MAX_STEPS` | `120` | 动态步数间隔上限 |
| `ZE_CTF_NO_PROGRESS_SECONDS` | `300` | 无新进展复审间隔 |
| `ZE_CTF_CIRCUIT_SECONDS` | `1800` | 深度复审间隔，最大 1800 秒 |
| `ZE_CTF_REVIEW_COOLDOWN_SECONDS` | `60` | 复审冷却间隔 |
| `ZE_CTF_REVIEW_TIMEOUT_SECONDS` | `60` | 单次复审超时 |
| `ZE_CTF_REVIEW_MAX_CALLS` | `4` | 每次复审尝试的请求上限 |
| `ZE_CTF_REVIEW_RETRIES` | `1` | 复审失败额外重试次数 |
| `ZE_CTF_MAX_QUESTION_CALLS` | `0` | 每题紧急请求硬上限，0 禁用 |
| `ZE_CTF_MAX_CONTEST_CALLS` | `0` | 比赛紧急请求硬上限，0 禁用 |
| `ZE_CTF_COORDINATOR_CALLS` | `0` | 主 Agent 紧急请求硬上限，0 禁用 |
| `ZE_CTF_MAX_QUESTION_SECONDS` | `0` | 每题累计运行时间硬上限，0 禁用 |
| `ZE_CTF_MAX_CHILDREN` | `2` | 每题存活子 Agent 数，0 禁止委派 |
| `ZE_CTF_MAX_CHILD_SPAWNS` | `20` | 跨代累计子 Agent 配额 |

两个平台镜像均读取这些变量。直接配置插件时，使用[策略 schema](src/policy.ts) 的 `scheduler` 字段，时间单位为毫秒。常规阈值触发复审；显式启用的紧急硬上限可直接停止工作。默认所有紧急硬上限为 0，不再用旧的每题 60 次、全场 600 次作为常规停止条件。

专家通过 `report_progress` 提交发现、剩余工作、阻碍、预计耗时及 1–8 个证据文件。文件须位于共享根目录，非空且每个不超过 1 MiB，重复内容不刷新进展时钟。主 Agent 仅检查已上报证据的有界摘录，不复制完整专家对话。单次复审有请求上限、超时及重试；失败进入 `review_failed`，保留环境和并发名额。页面显示原因，并提供 **重试复审** 和 **暂停并释放**。模型失败不代表题目无价值。复审串行处理，等待复审不消耗题目运行时间。

平台确认完成、明确暂停、换专家或启用的紧急硬上限会触发清理：Host 保存 `.ze-checkpoint.json`，停止并等待旧 Agent 树退出，释放环境，再次保存检查点。换专家使用同一工作区的新 Session，继承累计用量和精简报告；继续则保留原专家。重启时保守计入中断时间，先复审再恢复，重复启动不重置预算。旧版日志迁移到版本 2，保留请求计数和谱系，无法还原的历史步数从 0 开始。旧策略固定调用硬上限不会自动沿用。

已完成题目的专家会话继续显示在工作区，保留原生对话和工具记录供回看。调度器先持久化执行截止状态，再请求各活动所有者停止工作、等待退出并释放靶机，完成清理不再自动归档会话。

## Cyber Arena（长亭平台）适配器

内置 `cyber-arena` 适配器实现 `arena-agent/1` Challenges API。Host 只从进程环境读取 `ARENA_SOLVER_BASE_URL` 和 `BENCHMARK_TOKEN`。Token 只在服务端通过 `BENCHMARK_TOKEN` 请求头发送，不会由 Remote 返回、写入状态、传给模型或进入浏览器。

适配器支持题目发现、环境启动/轮询、`flag`/`text`/`file_ref` 提交、环境关闭、附件列表/下载、实时刷新和结束比赛。Cyber Arena 最多同时运行三个题目环境的限制会提供给总调度器。

## TSecBench 适配器

内置 `tsecbench` 适配器实现 TSecBench 的 `/openapi/v1/challenges` 任务 API。托管运行从平台注入的 `BENCHMARK_BASE_URL` 和 `BENCHMARK_TOKEN` 自动启动；本地运行可在比赛页面填写同一组连接信息。这些值只在当前 Host 进程内存中保存，不会写入工作区状态、比赛清单、日志或模型上下文。

适配器支持题目发现、三个环境的并发上限、多 Flag 计分、环境启动与关闭、明确提示扣分的 Hint、实时刷新和 Flag 提交。题目环境受损时，可通过幂等的关闭再启动流程获得新环境。

## CTF² 适配器

仅远程连接的 `ctf2` 适配器支持 DASCTF Agent 比赛、阶段发现、账号配额、个人附件、靶机启动/轮询/续期/关闭、flag、多 flag 套题和当前参与者专属的选择题。本地连接字段显示在原生比赛页面中，不提供托管上传或 Docker 自动启动路径。配置、传输参数和支持的题型见 [CTF² 连接指南](../../../deploy/ctf2/README.zh.md)。

DAS 对尚未分配的靶机返回 `status="none"`，适配器会针对该状态显式发送启动请求。删除请求被受理不代表释放调度名额：清理需要确认靶机不存在，账号提供配额列表时还要确认该靶机已从列表移除。清理失败时显示错误并保留名额。

平台配额限制同时调度的题目数，也约束后续 Web UI 修改。保存配置保留用户设置的并发，运行时取设置值与平台配额的较小值。重新连接前采用已保存的发现上限，重新连接后采用当前配额。发现时已完成的题目不会分配专家或消耗模型调用。远程连接绑定 Agent 和比赛身份，已有工作区不能被悄悄切换到另一场比赛。

## 状态与恢复

- `.ze-question.json`：题目权威状态。
- `.ze-contest.json`：总调度器权威状态。
- `.ze-contest-manifest.json`：不含凭据的平台发现快照，用于恢复与审计。
- `.ze-scheduler.json`：持久化队列、共享计数、旧代隔离记录和有界进展报告。
- `.ze-checkpoint.json`：题目交接记录；证据仍保留在原工作区。
- `/question <question.json>`：本地单题模式。
- `/contest <contest.json>`：本地清单比赛模式。

已有总调度工作区保留计数，中断题目先复审，再继续或重新分配。重复调用 `contest_start` 不会恢复预算暂停的题目或补充额度。不同比赛或平台必须使用新的工作区。同一比赛工作区不可同时运行两个 Host 进程。

## 平台扩展点

`ctx.zeCtf.registerPlatform()` 注册唯一命名的适配器。只要支持比赛发现，就会自动出现在 Web 页的平台下拉框中。适配器可声明本地连接字段，并按需实现就绪报告、发现、题目生命周期、Hint、附件、答案提交、刷新和完赛。内置 `manifest` 适配器继续服务离线流程，不宣称已经远端验旗。

## Model Experience

### 比赛调度

#### What the model sees

总调度器收到稳定角色指令、比赛标识、题目数量、环境并发上限以及分配/刷新/完赛工具。每个攻击专家只收到自己的题目信息、准确工作区根目录、共享目录规则，以及所选平台实际支持的工具。平台凭据对模型不可见。

#### Token effect

比赛启动时追加一条总调度任务，题目任务只在获得运行名额时创建。Host 不调用模型来轮询队列，仅在复审事件触发主 Agent，新 Agent 接收精简证据报告而非旧对话。阈值限制检查间隔，不限制金额或单次请求大小；原生压缩负责历史长度。

#### KV Cache effect

初始化后角色指令和工具目录保持稳定前缀；比赛和题目元数据位于该稳定前缀之后。

## Known Limitations and Deferred Work

- UI 手动填写的凭据只绑定当前 Host 进程，Host 重启后需要重新填写。
- 恢复以 Session 为单位；本包不负责监管 Host 进程崩溃。
- 证据新颖性只是有界的判断依据，文件变化不保证实质进展；主 Agent 仍需判断证据是否支持下一步。
- 预算暂停的题目需要操作人决定下一步，重启不会自动复活。没有预算日志的旧比赛从接管时开始计数，无法追溯之前的消耗。

工作区状态使用原子写入和跨进程锁，并会规范化路径，防止两道题指向同一个根目录。

### 开发备注

复审决策及版本 2 日志的设计依据见[架构记录](../../../.agents/notes/implemented/architecture/2026-12-25-ctf-review-budgets.zh.md)。
