---
description: "在 DSH 原生 Web 应用中加入 Ze Agent CTF 调度和攻击专家预设。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-ze-ctf

[English](README.md) | 中文

## 概述

该增量 bundle 叠加在 `dsh-base` 与 `dsh-web-app` 之上，挂载 `@deepseek-ai/dsh-ctf`，声明 `ze-attack-expert`，并将它设为新 Session 的默认预设。它不提供自定义 Client bundle，也不替换 DSH 原生页面。

## 目录

- [模型体验](#model-experience)
- [已知限制](#known-limitations-and-deferred-work)

## Model Experience

### Ze profile 组合

#### What the model sees

本 bundle 不直接提供模型内容；`ze-attack-expert` 预设与 `@deepseek-ai/dsh-ctf` 包分别负责模型可见的 persona、角色指令和工具 schema。

#### Token effect

本 bundle 的直接 token 影响为零；它组合的预设和服务分别说明自身上下文影响。

#### KV Cache effect

每个已创建 Agent 的 persona 与工具前缀保持稳定；后续 bundle 修改只会按照预设注册表生命周期影响新建或恢复的组合。

## Known Limitations and Deferred Work

- **该 bundle 依赖底层 Web profile** — 如果没有同时组合 `dsh-base` 和 `dsh-web-app`，所需 Host 服务会缺失并显式激活失败。

### 开发备注

该 bundle 必须保持增量化。CTF 业务行为归 `@deepseek-ai/dsh-ctf` 所有，原生 UI 行为继续由上游 DSH 包负责。
