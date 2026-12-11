# 澤agent（ze-agent）

## Dev4 重构

Dev4 位于 `packages/ze-agent`，采用“一道题、一个共享工作区、一个攻击专家”的新架构。解题模式直接创建单题运行单元，比赛模式通过平台调度器为每道题创建同一种运行单元。题内子 Agent 全部由攻击专家按需创建并直接使用题目根目录。

架构与运行说明见 [packages/ze-agent/README.md](packages/ze-agent/README.md)。

**面向 CTF 的自主解题引擎**：递归 Tree-GoT 森林 · 多 Agent 协作 · DSH 风格 Web 控制台 · 可选 Docker 工具执行层

[English](#english) · 中文（默认）

> 本项目基于 [Pi agent harness](https://github.com/earendil-works/pi)（MIT）深度改造，移除了编码助手模式，专注 CTF 解题与渗透测试场景。

---

## 这是什么

给 ze-agent 一段题目描述（和可选的靶机地址），它会自动侦察、拆解攻击面、并行探索多条路线、挖出 flag，并在你确认后完成验证与 writeup。整个过程可以在浏览器里实时观看、随时插手。

- **六种题目方向**：Web / Pwn / RE / Crypto / Misc / Pentest（渗透支持多主机、多 flag）
- **递归 Tree-GoT 森林**：主 Agent 侦察播种，多棵执行树并行递归分解，预算与死亡归因全自动管理
- **人在回路**：flag 必须过确定性闸门再经你确认才算数；你可以随时给任何 agent 指路、唤醒、关闭
- **完整留痕**：每一次运行的对话流、证据黑板、工件和 writeup 全部落盘可追溯

## 特性一览

| 特性 | 说明 |
| --- | --- |
| 🌲 递归森林执行 | 种子 → 树 → 子 agent 逐级分解；停滞自动唤醒、失败熔断、死亡向上归因 |
| 🚩 flag 双阶段闸门 | 确定性校验（格式正则 + 证明来源）→ 操作员确认队列；杜绝幻觉 flag |
| 🔢 flag 数量模式 | 单 flag（默认）/ 固定多槽 / **Auto 不限量**——确认不停止运行，手动收尾 |
| 💬 DSH 风格对话页 | 对话 / 解题 / 平台调度三模式合一；会话历史侧边栏；先选工作区再对话 |
| 📡 实况流 | 主 agent 与树内各 agent 的对话、工具调用、thinking 实时分页回放 |
| 🐳 Docker 工具层 | 可选的 tool worker（RPC）在容器里执行命令；没有 Docker 也能正常用 |
| 🧩 Skill 系统 | 技能库按需注入解题提示词，支持用户技能覆盖内置打法 |
| 🏁 平台中心调度 | 固定 API 获取题目、公告与 hint；先单 Agent GoT，失败自动回退完整多 Agent 森林 |

## 总体架构

```mermaid
flowchart TB
    subgraph ENTRY["入口"]
        UI["浏览器控制台<br/>http://127.0.0.1:4317<br/>对话页 · 运行页 · 设置"]
        CLI["CLI<br/>npx tsx src/cli.ts"]
    end

    ENTRY --> SUP["Supervisor 常驻进程<br/>管理多次运行 · 并发上限 · 中止"]

    SUP --> ENG["Engine 引擎<br/>回合调度 · 预算 · flag 闸门 · 巡逻"]

    subgraph FOREST["森林 Forest（每次运行一片）"]
        MAIN["主 Agent<br/>侦察 · 路由 · 播种/补种"]
        T1["树 t1<br/>根 agent 递归分解子 agent"]
        T2["树 t2 … tN<br/>共享统一证据黑板 · lineage 各自保留"]
    end

    ENG --> FOREST
    FOREST -->|"bash / read / write / edit"| TW["Tool Worker（RPC）<br/>Docker 容器 · 无 Docker 时退化为本地"]
    ENG --> LLM["LLM API<br/>Kimi 兼容端点 · 按角色配模型"]
    ENG --> DISK[".ctf/&lt;runID&gt;/<br/>forest.json · live.jsonl · writeup.md"]
```

## 一次解题运行的生命周期

```mermaid
flowchart LR
    A["💬 描述题目<br/>（对话页发送）"] --> B["Intake 确认范围<br/>方向 · target · flag 数量"]
    B --> C["主 Agent 侦察<br/>产出攻击面种子"]
    C --> D["播种成树<br/>多树并行递归执行"]
    D --> E["agent 挖出<br/>flag 候选"]
    E --> F{"⚙️ 确定性闸门<br/>格式匹配 + 证明可重放"}
    F -->|"拒绝（附原因回传）"| D
    F -->|"通过"| G["👤 操作员确认队列<br/>确认 / 拒绝 / 分配槽位"]
    G -->|"确认"| H["🚩 槽位落账<br/>Auto 模式：运行继续"]
    H --> I["手动收尾 → verify 重放证明<br/>→ 生成 writeup.md"]
```

## 快速开始

要求：Node.js ≥ 20（推荐 [tsx](https://github.com/privatenumber/tsx)），渗透/工具隔离场景另需 Docker。

```bash
# 1. 配置模型（首次启动会生成 ~/.ze-agent/ze-agentdev.json）
#    关键字段：model / baseUrl / credentials（或 ZE_KIMI_TOKEN 环境变量）

# 2. 启动常驻控制台
cd packages/ze-agent
npx tsx src/cli.ts --serve

# 3. 浏览器打开 http://127.0.0.1:4317
#    对话页选择工作区 → 选「解题」模式 → 描述题目 → 发送
```

渗透运行默认要求命令在容器内执行（只读挂载 `/workspace`、独立可写 `/work`、丢弃 capabilities、资源限额）：

```bash
docker build -f Dockerfile.attack -t ze-agent-attack:latest packages/ze-agent
```

## 三种工作模式（对话页左下角切换）

| 模式 | 用途 |
| --- | --- |
| **对话** | 自由聊天 + bash/read/write/edit 工具，直接操作当前工作区 |
| **解题** | 消息正文即题目描述，发送即启动一次完整解题运行；方向、target、flag 数量在方向弹层里设置 |
| **平台调度** | 中心协调器轮询平台并分发、监控题目；聚焦 GoT 未解时自动升级为完整森林，同时仍可自由对话 |

## flag 数量怎么定

- **1（默认）**：确认第一个 flag 即收尾，适合普通单 flag 题；
- **N（2-32）**：每棵树各自填满 flag1..flagN 槽位，全部填满才结束；
- **Auto**：不限数量，agent 找到多少收多少，确认 flag **不会**停止运行——收尾在运行页「森林」点「中止运行」。渗透多靶机场景推荐用这个。

## 目录结构

```
packages/
├── ze-agent/          # CTF 引擎与 Web 控制台（本项目主体）
│   ├── src/ctf/       #   引擎 / 森林 / flag 闸门 / 工具层 / Web 服务
│   ├── docs/          #   用户手册（中英双语）
│   └── Dockerfile.attack
├── ai / agent / tui/… # Pi harness 上游包（LLM 适配、agent 运行时等）
```

## 文档

- 用户手册：[English](packages/ze-agent/docs/USER_MANUAL.md) · [中文](packages/ze-agent/docs/USER_MANUAL.zh-CN.md)
- 详细说明：[packages/ze-agent/README.md](packages/ze-agent/README.md)
- 架构设计：[docs/ctf-tree-goh-architecture.md](docs/ctf-tree-goh-architecture.md)

## License

[MIT](LICENSE) · 基于 Pi agent harness（Copyright © 2025 Mario Zechner）

---
---

<a id="english"></a>

# ze-agent

**An autonomous CTF-solving engine**: recursive Tree-GoT forest · multi-agent collaboration · DSH-style web console · optional Docker execution layer

> A heavy derivative of the [Pi agent harness](https://github.com/earendil-works/pi) (MIT), stripped of the coding-assistant modes and focused on CTF solving and pentest workflows.

Give ze-agent a challenge description (and optionally a target), and it reconnoiters, decomposes the attack surface, explores multiple routes in parallel, digs out flags, and — once you confirm — verifies them and writes the writeup. Everything is watchable and steerable live in the browser.

## Highlights

- **Six categories**: Web / Pwn / RE / Crypto / Misc / Pentest (multi-host, multi-flag)
- **Recursive Tree-GoT forest**: the main agent scouts and seeds; execution trees decompose recursively with budgets, stall wake-ups, circuit breakers, and death attribution handled for you
- **Human in the loop**: flags must pass a deterministic gate (format regex + proof source) and then your confirmation queue — no hallucinated flags; steer, wake, or kill any agent at any time
- **Flag count modes**: single (default) / fixed N per tree / **Auto** (open-ended — confirmations never stop the run; you end it manually)
- **Chat console**: free chat / solve / platform-coordinator modes in one page, session sidebar, workspace-first workflow, live run cards with paged history
- **Docker tool worker (RPC)**: commands run inside a hardened container; everything degrades gracefully to local tools without Docker
- **Full audit trail**: forest state, live transcripts, artifacts, and `writeup.md` persist under `.ctf/<runID>/`

## Quick start

Requires Node.js ≥ 20 (plus Docker for pentest isolation).

```bash
# 1. Configure the model — first boot seeds ~/.ze-agent/ze-agentdev.json
#    (model / baseUrl / credentials, or ZE_KIMI_TOKEN)

# 2. Start the resident control plane
cd packages/ze-agent
npx tsx src/cli.ts --serve

# 3. Open http://127.0.0.1:4317 — pick a workspace, switch to 解题 (solve),
#    describe the challenge, send
```

Build the hardened attack image for pentest runs:

```bash
docker build -f Dockerfile.attack -t ze-agent-attack:latest packages/ze-agent
```

## Documentation

- User manual: [English](packages/ze-agent/docs/USER_MANUAL.md) · [中文](packages/ze-agent/docs/USER_MANUAL.zh-CN.md)
- Details: [packages/ze-agent/README.md](packages/ze-agent/README.md)
- Architecture: [docs/ctf-tree-goh-architecture.md](docs/ctf-tree-goh-architecture.md)

## License

[MIT](LICENSE) · Based on the Pi agent harness (Copyright © 2025 Mario Zechner)
