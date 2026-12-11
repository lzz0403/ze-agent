---
description: "每道题使用一个共享工作区和攻击专家 Session 的 CTF 调度服务。"
kind: "package-reference"
---

# @deepseek-ai/dsh-ctf

[English](README.md) | 中文

## 概述

该 Host 服务把 Ze Agent 的 CTF 业务接入 DeepSeek Harness，不替换原生 Web UI。比赛模式创建一个总调度 Session，再为平台发现的每道题创建一个原生 Workspace 和一个主攻击专家 Session。主攻击专家与其所有原生 DSH 子 Agent 直接共享题目工作区根目录，不创建 worktree 或 Agent 私有目录。

```text
比赛平台适配器
  -> 比赛总调度器 Session
       -> 题目 A Workspace + 攻击专家 -> 原生子 Agent
       -> 题目 B Workspace + 攻击专家 -> 原生子 Agent
```

适配器负责远端发现和生命周期请求；总调度器负责任务分配与进度；一个攻击专家只负责一道题。

## Cyber Arena（长亭平台）适配器

内置 `cyber-arena` 适配器实现 `arena-agent/1` Challenges API。Host 只从进程环境读取 `ARENA_SOLVER_BASE_URL` 和 `BENCHMARK_TOKEN`。Token 只在服务端通过 `BENCHMARK_TOKEN` 请求头发送，不会由 Remote 返回、写入状态、传给模型或进入浏览器。

适配器支持题目发现、环境启动/轮询、`flag`/`text`/`file_ref` 提交、环境关闭、附件列表/下载、实时刷新和结束比赛。Cyber Arena 最多同时运行三个题目环境的限制会提供给总调度器。

## 状态与恢复

- `.ze-question.json`：题目权威状态。
- `.ze-contest.json`：总调度器权威状态。
- `.ze-contest-manifest.json`：不含凭据的平台发现快照，用于恢复与审计。
- `/question <question.json>`：本地单题模式。
- `/contest <contest.json>`：本地清单比赛模式。

已有总调度工作区会恢复原有 Session。不同比赛或平台必须使用新的工作区。

## 平台扩展点

`ctx.zeCtf.registerPlatform()` 注册唯一命名的适配器。只要支持比赛发现，就会自动出现在 Web 页的平台下拉框中。适配器可按需实现就绪报告、发现、题目生命周期、附件、答案提交、刷新和完赛。内置 `manifest` 适配器继续服务离线流程，不宣称已经远端验旗。

## Model Experience

### 比赛调度

#### What the model sees

总调度器收到稳定角色指令、比赛标识、题目数量、环境并发上限以及分配/刷新/完赛工具。每个攻击专家只收到自己的题目信息、准确工作区根目录、共享目录规则，以及所选平台实际支持的工具。平台凭据对模型不可见。

#### Token effect

比赛启动时追加一条总调度任务和每道题一条初始任务。平台刷新和生命周期工具结果按普通回合增加 Token。

#### KV Cache effect

初始化后角色指令和工具目录保持稳定前缀；比赛和题目元数据位于该稳定前缀之后。

## Known Limitations and Deferred Work

- 平台凭据必须在启动 DSH 前注入 Host 进程环境。
- 恢复以 Session 为单位；本包不负责监管 Host 进程崩溃。

工作区状态使用原子写入和跨进程锁，并会规范化路径，防止两道题指向同一个根目录。
