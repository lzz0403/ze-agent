---
description: "CTF 比赛发现、共享题目工作区与复审调度。"
kind: "package-group"
---

# ctf/ — 比赛调度

[English](README.md) | 中文

## 概述

通过平台适配器运行授权比赛，由主 Agent 调度每道活动题目的专家。专家及子 Agent 共享题目工作区和复审预算，原生 DSH 服务持有 Session、工具和子 Agent 生命周期。

## 目录

- [包](#packages)
- [相关文档](#related-documentation)
- [开发说明](#dev-note)

<a id="packages"></a>
## 包

| 包 | 职责 | ctx key |
| --- | --- | --- |
| [ctf/](ctf/README.zh.md) | 平台适配器、预算队列和主 Agent 复审 | `ctx.zeCtf` |

<a id="related-documentation"></a>
## 相关文档

- [CTF 子系统](../../docs/subsystems/ctf.zh.md) 说明职责和恢复边界。
- [原生比赛页面](../client/ui-ctf/README.zh.md) 提供连接、配置和恢复操作。

<a id="dev-note"></a>
## 开发备注

[复审预算决策](../../.agents/notes/implemented/architecture/2026-12-25-ctf-review-budgets.zh.md)。
