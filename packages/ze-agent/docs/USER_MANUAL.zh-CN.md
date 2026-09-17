# ze-agent 用户手册

**澤agent**——专用 CTF agent，基于递归 Tree-GoT 引擎：main agent 播种攻击树，
树 agent 递归地执行与分解，每棵树的黑板协调证据，死亡自底向上渗透，直到
某个 flag 通过与题目模式匹配的本地或远程验证，或整片森林耗尽。

[English User Manual →](./USER_MANUAL.md)

## 目录

- [1. 环境要求](#1-环境要求)
- [2. 获取 ze-agent](#2-获取-ze-agent)
- [3. 首次启动与配置](#3-首次启动与配置)
- [4. 技能库——你的套路知识层](#4-技能库你的套路知识层)
- [5. 从 CLI 发起一次任务](#5-从-cli-发起一次任务)
- [6. 单 run 的 Web 控制面](#6-单-run-的-web-控制面)
- [7. 常驻 Supervisor 模式(`--serve`)](#7-常驻-supervisor-模式---serve)
- [8. Web 界面逐页说明](#8-web-界面逐页说明)
- [9. HTTP API 参考](#9-http-api-参考)
- [10. 运行产物](#10-运行产物)
- [11. Docker 攻击镜像](#11-docker-攻击镜像)
- [12. 分享 ze-agent 给他人](#12-分享-ze-agent-给他人)
- [13. 安全、Scope 与合规](#13-安全scope-与合规)
- [14. 故障排查与常见问题](#14-故障排查与常见问题)

---

## 1. 环境要求

| 要求 | 说明 |
| --- | --- |
| 模型凭证 | Kimi 兼容端点的 token(见 [§3.3](#33-优先级与环境变量))。所有 LLM 调用(树 agent、main agent、verify/writeup)都依赖它。 |
| Node ≥ 22 + npm | 仅源码运行(`npx tsx`)时需要;编译后的二进制不需要。 |
| bun(可选) | 仅自己编译二进制(`build:binary`)时需要。 |
| Docker(可选) | 使用攻击镜像(真实靶机、完整安全工具链)时需要。 |

ze-agent 有两种运行方式,对用户的要求不同:

| 方式 | 命令 | 适用场景 |
| --- | --- | --- |
| 单 run(CLI 姿势) | `ze-agent --target <url>` | 一次只打一场,终端为主。 |
| 常驻 supervisor | `ze-agent --serve` | 浏览器里做配置、同时跑多个 run、全流程网页操作。 |

---

## 2. 获取 ze-agent

### 2.1 源码运行

```bash
cd pi-main
npm install
npm run build
cd packages/ze-agent
npx tsx src/cli.ts --help
```

### 2.2 编译二进制

```bash
cd packages/ze-agent
npm run build:binary        # → dist/ze-agent(.exe)——单文件,内嵌运行时
./dist/ze-agent --help      # 无 Node/bun 环境也能运行
```

跨平台:用 `bun build --compile --target bun-linux-x64 …` 交叉编译,或直接在攻击容器里构建 Linux 版。

### 2.3 Docker 攻击镜像

预构建的 `ze-agent-attack:latest`(Kali 工具链 + ze-agent)是打真实靶机的推荐方式——见 [§11](#11-docker-攻击镜像)。

---

## 3. 首次启动与配置

### 3.1 配置文件 `ze-agentdev.json`

首次启动时,如果任何地方都没有配置(没有 `--config`、没有 `<cwd>/ze-agentdev.json`、没有用户级文件),ze-agent 会**自动播种 `~/.ze-agent/ze-agentdev.json`**。生成的文件**刻意不含凭证**——请自行添加。可以直接编辑该文件,也可以用 web **设置页**(带校验,保存自动留 `.bak`)。

发现顺序:`--config <路径>` → `<cwd>/ze-agentdev.json` → `~/.ze-agent/ze-agentdev.json`。可直接复制 `packages/ze-agent/ze-agentdev.example.json`。

开发版不会自动读取旧的 `ze-agent.json`；如需沿用其中仍然有效的字段，请手动迁移到 `ze-agentdev.json`，并删除已经下线的 `platform.adapter` / `platform.skill`。

### 3.2 全部字段

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `model` | string | 所有角色的默认模型 id(如 `"k3"`)。 |
| `mainModel` / `treeModel` / `verifyModel` | string | 按角色的模型覆盖。通用端点可用裸模型 id 或 `kimi/<id>`；OpenCode Go 可用裸 id 或 `opencode-go/<id>`。 |
| `baseUrl` | string | 端点 URL,如 `https://api.kimi.com/coding`。 |
| `baseUrlMode` | string | `"base"`（默认）由所选协议追加标准请求路径；`"exact"` 把 `baseUrl` 当作完整请求 URL，不追加任何后缀。适用于已经给出完整请求地址的模型网关。 |
| `api` | string | 端点适配器：`"anthropic"`（默认）、`"openai"`（chat/completions 兼容）或 `"opencode-go"`。OpenCode Go 模式按内置模型目录自动选择 messages、chat/completions 或 responses，无需填写 `baseUrl`，并自动发送每个 Agent 会话稳定的 `x-opencode-session`。 |
| `token` | string | 直接 token。建议用 `credentials`,别把明文 token 提交进仓库。 |
| `credentials` | string | 凭证 JSON 文件路径(含 `access_token`;每次请求都重读,轮换自动生效)。 |
| `budgets` | object | §9 十个预算键的任意子集(下表)。 |
| `maxConcurrentRuns` | number | 仅 supervisor:同时活跃 run 的上限(默认 `2`)。 |
| `webPort` | number | Web 控制面端口(默认 `4317`)。 |

非法键或非法值是**硬错误**——被静默忽略的预算是安全问题,启动会拒绝并列出全部问题。

### 3.3 优先级与环境变量

```
CLI --model  >  ze-agentdev.json  >  ZE_* 环境变量  >  内置默认
```

| 环境变量 | 含义 |
| --- | --- |
| `ZE_KIMI_TOKEN` | 直接 token(`token` 的回退)。 |
| `ZE_KIMI_CREDENTIALS` | 凭证文件路径(`credentials` 的回退)。 |
| `ZE_BASE_URL` | 端点 URL(`baseUrl` 的回退)。 |
| `ZE_BASE_URL_MODE` | URL 模式 `base`/`exact`；`exact` 时不追加协议请求路径。 |
| `ZE_API` | 端点适配器 `openai`/`anthropic`/`opencode-go`（`api` 的回退；无法识别的值按 `anthropic` 处理）。 |
| `OPENCODE_API_KEY` | OpenCode Go API Key（选择 `opencode-go` 且配置未写 `token` 时使用）。 |
| `ZE_MODEL` | 默认模型 id(`model` 的回退)。 |
| `SPIKE_*` | 上述四个的旧别名,仍然生效。 |

默认凭证文件:`~/.kimi-code/credentials/kimi-code.json`。

### 3.4 预算参考(`budgets` 对象)

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `maxTrees` | 6 | 同时存活的种子树(死树让位)。 |
| `maxDepth` | 5 | 树内 lineage 最大长度。 |
| `maxNodesPerTree` | 16 | 每棵树的 agent 数。 |
| `maxTotalNodes` | 48 | 全森林 agent 数。 |
| `maxIdeasPerTurn` | 3 | 每个 agent 轮次的分解扇出。 |
| `maxRefillsPerIdea` | 2 | 每个 idea 的 refill 提问上限,到顶强制判死。 |
| `maxConcurrentAgents` | 6 | 单 run 内并发的 agent 轮次。 |
| `agentTurnTimeoutSec` | 600 | 单轮超时;超时按执行失败处理。 |
| `maxAgentRespawns` | 2 | 超时/供应商失败后,在同一会话内续跑的次数。 |
| `maxConsecutiveAgentFailures` | 3 | 连续失败达到此值后打开唤醒熔断。 |
| `patrolIntervalSec` | 120 | main agent 巡逻周期。 |
| `mainReconMaxToolCalls` | 12 | Scout 工具执行次数上限,到顶进入 Router 阶段。 |
| `mainReconCommandTimeoutSec` | 90 | Scout 单条 Bash 命令上限。 |

CLI 覆盖:`--budget maxTrees=2 --budget maxTotalNodes=12`(可重复)。
运行中覆盖(活跃 run):web 的 **Budgets** 表单或 `POST /api/runs/:id/budgets`。

---

## 4. 技能库——你的套路知识层

技能是 agent 用来路由的打法手册。ze-agent 自带**内嵌底座技能库**(`ctf-web`、`re-unicorn-emulation`),随构建产物嵌入——零安装开箱即用,`bun compile` 二进制和 Docker 镜像完全自包含(无需挂载技能目录)。你的自编技能叠加其上,同名用户技能**覆盖**底座。格式指南见 `packages/ze-agent/skills/README.md` + `skills/template/SKILL.md`。

- **位置**:`~/.ze-agent/skills/<技能名>/SKILL.md`(一技能一目录;附件放在 `SKILL.md` 旁边)。底座技能在每次发现时物化到 `~/.ze-agent/skills-bundled/` 缓存目录——不要手改,每次全量覆写。
- **格式**:YAML frontmatter——`name`(必须等于目录名,小写连字符)、`description`(agent 用来路由判断的一行)、可选 `disable-model-invocation`。正文按模板五段:Checklist → 工具命令速查 → Payload 样例 → 判据(什么算有戏)→ 已知死路。
- **agent 怎么用**:系统提示词只列 `name` + `description`(渐进披露);agent 按需用 `load_skill(name)` 工具拉取正文——不加载不占上下文。启动 run 时会发现技能库并打印清单。
- **三层分工**:提示词是行为规则,黑板是本案事实,技能是可复用套路。本案死路进黑板(死 idea 记录);全局死路进技能。

---

## 5. 从 CLI 发起一次任务

### 5.1 Intake 流程

```bash
npx tsx src/cli.ts --category web --description "审计本地靶场" --target http://127.0.0.1:8080
./dist/ze-agent --category re --description "逆向 ./chall"  # Target 留空
```

你依次看到:

1. 澤agent banner(首次启动还会看到 `created default config: …`)。
2. **collect**——依次询问:方向(`web/pwn/re/crypto/misc/pentest`)、题目描述(必填)、授权目标(可空)、附加 scope 与交战约束。任何问题时输 `q` 中止。
3. **confirm**——完整 scope 与预算渲染出来,只有明确输 `yes` 才开始;`no`/`edit` 回到收集。
4. `run created: <worktree>/.ctf/<runID>/`——引擎接管:main agent 播种、树生长、进度行滚动。
5. **终局**——自动 verify + writeup:`terminal verdict: …; writeup: …/writeup.md`。

### 5.2 无 Target 的本地题

Target 留空即可运行 RE、Crypto、Misc 等本地题。Main Agent 会先用
`bash/read/write/edit/load_skill` 读取附件并侦查，再根据初步分析生成树入口。
此模式禁用网络命令，flag 需要由本地命令输出证明。裸 `ze-agent`(或
`ze-agent --web`)会在对话里依次补问缺失字段。

### 5.3 Scope 文件(`--scope-file`)

用 JSON 预填 intake(缺的部分仍会询问):

```json
{
  "category": "web",
  "description": "审计授权靶场并获取 flag",
  "target": "https://target.htb",
  "scope": ["target.htb", "10.10.10.0/24"],
  "constraints": ["no brute force on /login"],
  "flagTemplate": "flag\\{[0-9a-f]{32}\\}"
}
```

`flagTemplate`(也可用 CLI `--flag-template <regex>`)
是可选的 flag 格式:候选必须**全串匹配**该正则(自动加 `^(?:…)$` 锚定),
否则确定性闸门直接拒绝。编译不通过的正则会在 intake 报错,并按不匹配处理。

`flagCount`(也可用 CLI `--flag-count <n>`;整数
1–32,默认 1)声明一个多 flag 题目:每棵树各自维护 `flag1..flagN` 槽位——agent
提交候选时声明目标槽位,并附带软上下文(`target`/`port`/`service`/`vuln`,
汇入"已认领攻击面"视图),每次确认只填候选所在树的一槽,全部树的槽位都经你
确认后 run 才结束。确认只是里程碑不是终点:引擎会自动唤醒提交者继续深挖
(提权、root flag、横向侦察)。pentest 题目的推荐姿势是 3 个槽位加
森林级预算(maxTrees 6 / maxDepth 6 / 并发 4),用 CLI `--flag-count 3`
或在设置页预算里配好;pentest run 自带打法:
Scout 按确认的服务端口一端口一种子,树 agent 遵循 pentest playbook(认领自己的
host:port、whoami→提权→root flag、横向新目标由父 agent 分解子 agent 负责(留在本树,flag 进本树槽位)),
且每个角色都看得到已认领攻击面,不会重走已拿下的地盘。flag 值层面也
去重:候选串与任何已确认(任何树任何槽)或已排队的串相同,闸门直接
auto-pass 不再进队。声明已占槽的候选照常进队——确认时由你指定放进哪个
空槽(控制台确认对话框总是列出该树空槽;CLI 在声明槽被占时必须用
`flag accept <recordID> <槽位>` 指定空槽)。

### 5.4 WebSocket 目标(`ws://` / `wss://`)——wsrx 隧道

有些平台发的靶机是一个 WebSocket 流量反射端点,例如
`wss://ctf.xidian.edu.cn/api/traffic/<token>?port=80`——每一条连到该
URL 的 WebSocket 连接都是通往内部服务的一条新 TCP 流。直接把它当
target 传进去即可,ze-agent 会自动转换:

```bash
ze-agent --target "wss://ctf.xidian.edu.cn/api/traffic/<token>?port=80"
```

run 启动时引擎会拉起一个 `wsrx`(WebSocketReflectorX)客户端,绑定一
个临时回环端口,并把确认后的 scope 主目标改写为
`http://127.0.0.1:<端口>`——控制台会打印映射:

```text
WebSocket target — tunneling via wsrx: wss://ctf.xidian.edu.cn/api/traffic/<token>?port=80 → http://127.0.0.1:39127
```

- 树 agent 打的是普通的 HTTP 回环端点;每条 TCP 连接由 wsrx 通过一次
  新的 WebSocket 拨号转发出去。
- 原始 `wss://` URL 会作为 scope 约束保留可见(也会进战报)。远端主机
  **不会**被加入攻击白名单——只有 wsrx 进程与它通信。
- wsrx 进程是 run 的基础设施:run 结束或中止时自动回收。运行中千万不
  要杀掉它——目标会随之消失。
- `wsrx` 已随攻击镜像发布。裸二进制使用时,把 `wsrx` 可执行文件放进
  `PATH`(见该项目的 releases);找不到二进制时 run 会在任何模型调用
  之前中止并给出安装提示。
- 注意:scope 拦截是主机粒度的,走隧道的 run 会把整个 `127.0.0.1` 放
  进 scope——这又是应该在专用攻击容器里运行的一个理由。

### 5.5 运行中的输入

| 输入 | 效果 |
| --- | --- |
| 自由文本 / `steer [tN/a0] <方向>` | 自由文本作为全局引导；提供树根时只引导该执行树。待答期间仍可执行 `revive`、`flag`、`kill`、`wake`，下一条非命令文本才作为回答。 |
| `revive <recordID> <理由>` | 唯一复活通道:把死 idea 记录翻回 `alive`(绝不级联),并唤醒其属主。例:`revive t2/r7 编码绕过应该可行`。 |
| `flag` | 列出 flag 确认队列:已确认的 flag、待确认候选(记录 ID、候选串、软上下文、证明命令)、已拒绝的串。多 flag run 会先按树列出 `flag1..flagN` 槽位占用(每棵树的已确认/空槽及上下文)。 |
| `flag accept <recordID> [槽位]` | 确认一个待确认候选并填入其槽位:单 flag run 置位 flag、森林停摆、进入终局阶段;多 flag run 只填候选所在树的一槽、森林继续工作,直到全部树的槽位被确认(不带槽位的 accept 会被拒绝,并列出空槽——声明槽被占时必须指定一个空槽;与已拿下或已排队候选同值的串不会进入队列)。 |
| `flag reject <recordID> [理由]` | 作废该候选(同一字符串不再进入队列),并带你的理由唤醒提交者继续干活。 |
| `kill <agentID>` | 定点关闭:杀掉该 agent 及其全部后代子树——运行中的回合被中止、排队回合被丢弃、idea 按叶先根后翻死(杀 root 即杀整棵树)。不删任何数据:`revive <recordID> <理由>` 可逐个救回。 |
| `quit` / `q` / `exit` / `abort` | 中止 run;所有会话和黑板保留在盘上。 |
| `Ctrl+C` | 等同 `quit`(根 `AbortController`)。 |

**flag 由你拍板。** 通过确定性闸门的候选不再自动结束 run:它进入待确认
队列(web 控制台同步显示),森林继续工作——其他 agent 还能提交别的候选,
被拒绝的候选串永久封禁。只要有候选待确认,run 就拒绝 finish,欠着你一个
决定就不会自己结束。web 控制台有同样的确认/拒绝入口(面板按钮或输入行)。
多 flag run(`flagCount` > 1)里一次确认只填候选所在树的 `flag1..flagN` 中的一槽,
不会结束 run——全部树的槽位都被确认后 run 才结束;控制台的 flag 面板在待确认
队列上方按树分组显示槽位网格(带各槽的 host:port/服务/漏洞上下文),确认时总是
列出该树空槽供你选择(声明槽仍空时默认沿用)。

### 5.6 Worktree——在项目文件夹里运行

ze-agent 把**启动时所在的工作目录**当作 worktree，它决定三件事:`.ctf/` 建在哪、
`ze-agentdev.json` 从哪发现(worktree 里的文件优先于用户级)、以及所有 agent 工具
(`bash`、`read`、`write`、`edit`)的工作目录。

```bash
cd /path/to/your-project
ze-agent --serve                 # 或:ze-agent --target <url>
# run 产物落在 /path/to/your-project/.ctf/<runID>/
# /path/to/your-project/ze-agentdev.json(可选)覆盖 ~/.ze-agent 的设置
# 树 agent 以你的项目文件夹为 cwd 工作
```

Docker 方式:把项目文件夹挂载进容器(替换默认 workspace):

```bash
docker run --rm -it --cap-add NET_RAW --cap-add NET_ADMIN -p 4317:4317 \
  -v "/path/to/your-project:/workspace" -w /workspace ze-agent-attack --serve
# 或用 compose 栈:
ZE_WORKSPACE=/path/to/your-project docker compose up -d
```

注意:把 `.ctf/` 加进项目的 `.gitignore`;agent 对项目**可读也可写**(只有
`.ctf/` 路径被钩子拒绝)——这是为源码审计类挑战设计的,别指向生产代码库;web
界面按 worktree 分列 run,不同项目文件夹的 run 互不相见。每个 agent 的临时文件
也不会散落到项目根目录:agent `t1/a0` 的草稿目录是 `.ctf/<runID>/work/t1-a0/`,
Scout 是 `work/scout/`,verify 是 `work/verify/`(自动创建;证明产物仍经
save_artifact 落 run 目录)。

### 5.7 你会得到什么

- **拿到 flag 且经你确认** → 过闸候选要等你的 `flag accept`(CLI 或 web 控制台)才算数;有 Target 时要求远程证明,无 Target 时要求本地命令输出。之后 verify 会实际重跑证明命令复核,writeup 携带 winning lineage。
- **森林耗尽** → unresolved 报告:每棵树探索过的链、死亡原因、被阻 agent、被拒/未试的 idea、你的全部复活记录。
- 一切保留在 `.ctf/<runID>/`(见 [§10](#10-运行产物))。

---

## 6. 单 run 的 Web 控制面

任意单 run 加 `--web` 即内嵌控制面(默认 `http://127.0.0.1:4317`):

```bash
ze-agent --web --target <url>         # CLI 跑,同时有控制面
ze-agent --web-intake --target <url>  # intake 也在浏览器里答
ze-agent --web-host 0.0.0.0 --web-token <≥16位> --target <url>  # 远程访问
```

控制面提供:run 列表、森林、树、transcript、产物、SSE 实时流,以及 revive / wake / 预算 / abort / flag 确认控制——与 CLI 完全同入口。单 run 附着;历史 run 可浏览。

---

## 7. 常驻 Supervisor 模式(`--serve`)

```bash
ze-agent --serve
# web control plane: http://127.0.0.1:4317
```

常驻 supervisor 宿主 web UI 和 **N 个进程内引擎 run**(默认上限 `maxConcurrentRuns: 2`;超限的启动会被拒绝并给出原因)。用它:

- 在浏览器里管理设置(不用手改 JSON);
- 在**对话页**发起 run（输入卡左侧切到「解题」模式，选方向、发描述即启动）;
- 在每个 run 的**控制台**观察和操控;
- 重启后照样浏览全部历史(`.ctf/`)。

`Ctrl+C` 中止所有 run 并关闭控制面。远程绑定同规则:`--web-host <host> --web-token <≥16位>`。

---

## 8. Web 界面逐页说明

**“对话”页**（`#/chat`）是整个控制面的主入口：左侧会话列表（服务端多会话，JSONL 持久化在 `<worktree>/.ze-agent/chat-sessions/`），右侧 748px 消息列 + 吸底输入卡。助手默认挂载 `bash / read / write / edit` 工具直接操作当前工作目录，思考过程与工具调用默认折叠成单行，点击展开 IN/OUT 详情。模型按 ze-agentdev.json 的 `model`/`baseUrl`/`token` 解析，每次发送重新读取——设置页改模型立即生效。bash 有危险命令拦截（`rm -rf /`、fork bomb 等），`.ze-agent/chat-sessions/` 对工具封闭。

输入卡左下角是**模式 chip**（dsh 风格胶囊，点开上开弹层选择）：

- **对话**：自由聊天 + 工具操作（默认）。
- **解题**：选后出现方向 chip（web/pwn/re/crypto/misc/pentest，弹层底部可填可选 target）；消息正文即题目描述，发送 = `POST /api/runs` 启动一次完整运行，消息流里插入 run 卡片（方向、run ID、「打开控制台」链接）。预算与角色模型用设置页默认值；更细的覆盖（flagTemplate/flagCount/预算/角色模型）仍走 CLI 启动。
- **平台调度**：输入卡上方出现**中心协调器状态胶囊**（平台 host、运行/停止、题目数、同步/启动/停止按钮）；弹层展示题目当前解题阶段和最近调度事件，每 5 秒刷新。此模式下发送消息仍是自由对话。

**平台调度模式**：在设置页填写 `platform`（Benchmark Base URL、Benchmark Token、轮询间隔、并发题目数），重启 supervisor 后即可启动中心协调器。它通过 TSec Benchmark 固定 API 获取题目，监控题面、Flag 进度和容器状态，并统一启动/关闭容器和提交 Flag。每题先启动一个 `maxTrees: 1` 的聚焦 GoT run：主解题 Agent 先列出并排序多种方向，从最可能方向开始，只为边界明确的下游任务创建子 Agent。聚焦阶段未收齐全部 Flag 时，协调器自动切换到原有完整多 Agent 森林。题目 Agent 不持有 `BENCHMARK_TOKEN`，也不直接调用平台 API。平台 Hint 会扣分，因此不会自动轮询，只有操作员明确确认后才会获取并注入当前 run。

平台专用模型网关是可选项。设置页不勾选“使用独立模型网关”时，不写入 `platformModel`，平台 run 直接继承默认模型配置；勾选后，平台 run 的 main/tree/verify 全部使用 `platformModel.model`。通用适配器通过其中的 `baseUrl`、`api`、凭证和 `baseUrlMode`（`base` 或 `exact`）访问；选择 `opencode-go` 时端点由模型目录管理，只需模型与凭证。持久化状态只记录题目 ID、run ID、Flag 进度、候选哈希和提交结果，不保存 Benchmark Token、模型 API Key 或 Flag 明文。

最小配置如下；`BENCHMARK_BASE_URL`、`BENCHMARK_TOKEN` 和 VPN 信息由 TSecBench 创建跑分任务后下发：

```json
{
  "mode": "platform",
  "platform": {
    "baseUrl": "<BENCHMARK_BASE_URL>",
    "benchmarkToken": "<BENCHMARK_TOKEN>",
    "pollIntervalSec": 30,
    "maxConcurrentExercises": 3,
    "autoStartEnvironments": true
  }
}
```

这个配置不含 `platformModel`，因此使用默认模型。只有需要独立网关时才在设置页勾选，或手工添加完整的 `platformModel` 对象。

### 8.1 平台 API 是怎样接入的

平台接入不是把 Benchmark Token 塞给 Agent 后让模型自己写 `curl`，而是在 supervisor 内运行确定性的 `PlatformCoordinator`。协调器独占 Token，题目 Agent 只看到题面、授权范围、VPN 下可直连的容器地址和已由操作员确认获取的 Hint。平台侧上新、题面变化、Flag 进度和容器状态由协调器轮询，并通过运行控制入口投递到统一黑板。

| 平台接口 | ze-agent 中的用途 |
| --- | --- |
| `GET /openapi/v1/challenges` | 拉取全部题目及题面、难度、分值、Flag 进度、完成状态和容器地址。 |
| `POST /openapi/v1/challenges/start?unique_code=...` | 启动指定题目的容器；平台最多允许 3 个活跃容器。 |
| `GET /openapi/v1/challenges/hint?unique_code=...` | 获取会扣分的 Hint；ze-agent 仅在操作员显式确认后调用。 |
| `POST /openapi/v1/challenges/submit` | 提交 `{ unique_code, flag }`；保留完整 Flag 文本并跟踪多 Flag 进度。 |
| `POST /openapi/v1/challenges/close?unique_code=...` | 解出、关闭或重启题目时关闭平台容器。 |

客户端固定使用 `/openapi/v1/challenges` 路由族和 `BENCHMARK_TOKEN` 请求头，不再保留通用适配器、DASCTF 适配、对比适配器或平台 Skill 生成流程。平台请求串行限速，HTTP 429 按 `Retry-After` 或指数退避重试，网络失败不会误记为 Flag 错误；`404/409/503/422` 的错误体按平台的 `{ code, message, detail }` 保留。

每道开放且未解的题启动独立 run。聚焦阶段固定为一棵主树，Scout 的多个方向折叠进同一个主解题提示；失败后回退阶段恢复完整森林预算与原有多 Agent 逻辑。每个 run 使用统一黑板投影：其他树的 observation、受支持结论、note 与 flag 记录对所有 Agent 可见，而记录作者、lineage 和 refill 归属保持不可变。

拿到候选 Flag 后由协调器立即通过固定 API 提交。协调器同时监听运行中的候选和终局阶段写入 `forest.json` 的最终 Flag，以完整 Flag 文本（仅去除首尾空白）的 SHA-256 去重。单题可以有多个 Flag：一次正确提交只更新 `correct_flag_count`，必须达到 `flag_count` 才把题目标成已解并关闭容器。平台列表中的 `is_completed` 是最终真值，本地 Agent 产出 Flag 本身不会把题目标成已解；重复正确提交返回的 `409 duplicate` 会通过重新读取进度安全对齐。

### 8.2 长任务的上下文治理方案

规划采用“分代 Agent + 分层私有记忆”：逻辑 Agent ID 不变，但模型会话按 `t1/a0/e1 → checkpoint → t1/a0/e2` 换代。旧 JSONL 保留在磁盘用于审计和 writeup，不再整段灌入新会话。

新一代只接收四层上下文：最近约 `24–40` 条消息或 `60k–100k` token 的工作窗口；本树私有、带证据引用的结构化 `TreeCheckpoint`；从资产图按当前 host/service/file/function/漏洞类型检索出的直接相关共享事实；以及大型日志、反编译、源码和抓包的路径、哈希、记录 ID 与少量摘录。不会跨树共享自由文本推理，失败尝试也只保存为带引用的结构化排除记录。

建议在上下文占用 `55%` 时增量写 checkpoint，`70%` 时切换新 epoch，`82%` 时停止启动新工具并强制交接；同时结合 `30–50` 次工具调用、`20–30` 分钟、连续多轮无新证据、攻击方向改变和侦察/利用/验证阶段切换触发。无论如何压缩，都必须保留授权 Scope、Flag 格式、平台剩余次数、已拒绝候选哈希、确认端点/凭证引用/会话、当前执行节点、硬墙状态和危险操作约束。

重点不是把长对话总结成另一段长文本，而是组合短工作窗口、带引用的树内私有状态、资产图检索和磁盘产物，在保持树间思维隔离与真实横向协作的同时控制上下文长度。

### 8.3 统一黑板与调度状态

协调器状态持久化到 `.ze-agent/platform/coordinator.json`，记录题目、阶段、run 历史、候选哈希和调度事件，但不保存 Benchmark Token、模型密钥或 Flag 明文。旧的 `campaign.json` 不再导入，旧 `platform.adapter`、`platform.skill`、`serverHost`、`accessKey` 等配置会直接报错，避免静默回到已删除的旧流程。

运行内仍以每棵树的不可变记录集保存审计来源，但提示投影会把其他树的有效证据汇入统一黑板视图。Agent 可以读取和使用共享结果，并通过自己的 `submit_turn_result` 继续追加记录；若要把其他树的结果作为最终证明，必须独立复现。资产图仍由 `asset`、`service`、`finding`、`access`、`route`、`credential`、`session` 七类结构化事实生成，执行森林图保留 Agent 父子关系和死亡回溯。

| 页面 | 功能 |
| --- | --- |
| **运行(首页)** | 全部 run,带状态徽章(active / alive / dead / completed)和 flag;每张卡片还显示开始时间和总耗时(进行中的实时跳动)。活跃 run 点进控制台;已结束的点进森林页。有待答问题会在顶部出卡片。 |
| **对话** | 自由对话 + 输入卡上的模式 chip：对话 / 解题 / 平台调度（中心协调器状态、题目阶段与事件）。 |
| **设置** | 分类布局编辑 `ze-agentdev.json`，包括模型、预算、TSec Benchmark 连接和可选的平台专用模型网关；保存时整页校验并留 `.bak`。 |
| **控制台 → 控制台 tab** | 实时事件流(SSE)+ 进度快照 + 输入行:自由文本用于全局引导，`steer tN/a0 <方向>` 定向一棵树，另支持 `revive`、`wake`、`kill`、`flag accept/reject`、`quit`。若有待答问题，下一行始终优先作为回答，不会被 steer 命令截走。页头显示开始时间、结束时间和总耗时(进行中每秒跳动)。flag 确认面板列出待确认候选,带「确认」「拒绝」按钮(拒绝会弹出理由输入),实时刷新;多 flag run 在面板上方按树分组显示 `flag1..flagN` 槽位网格(每棵树 N/M 进度,已确认槽带 host:port/服务/漏洞上下文;确认时总是提供槽位选择——列出该树空槽,声明槽仍空时默认沿用),待确认候选带树归属与软上下文。快捷按钮:改预算、Abort。引擎待答问题以表单呈现。 |
| **控制台 → 森林 tab** | agent 树形图(每个节点带 state 和 idea 状态)+ 黑板记录流(最新在前);死 idea 卡片上有 **Revive** 按钮。 |
| **控制台 → 产物 tab** | `writeup.md` 和 `exploit/ mirror/ source/ local-lab/` 下的所有文件,可查看可下载。 |
| **接入确认** | 单 run 的 `--web-intake` 姿势下,在浏览器里回答 intake 问题。 |

---

## 9. HTTP API 参考

除注明外均为 JSON。控制类端点只接受**活跃 run**(读取对盘上任何 run 开放)。配置了 token 后,所有 `/api/*` 调用必须携带(`Authorization: Bearer <token>`;SSE 也接受 `?token=`)。

| 方法与路径 | 用途 |
| --- | --- |
| `GET /api/runs` | run 列表(含当前 intake 视图)。 |
| `POST /api/runs` | **启动 run**(向导载荷)→ `201 { runID }` 或 `409 { problems }`。 |
| `GET /api/intake` | 当前 intake/问题视图。 |
| `POST /api/intake/confirm` | 回答等待中的 intake 问题。 |
| `GET /api/runs/:id/forest` | 森林摘要:快照、预算、树、leftover 种子。 |
| `GET /api/runs/:id/trees/:root` | 该树完整黑板(agent + 全部记录)。 |
| `GET /api/runs/:id/trees/:root/agents/:aid/transcript` | 该 agent 的 JSONL 会话条目。 |
| `GET /api/runs/:id/artifacts` | run 产物列表。 |
| `GET /api/runs/:id/artifacts/<path>` | 下载单个产物(防符号链接逃逸)。 |
| `GET /api/runs/:id/events` | SSE 实时流(`Last-Event-ID` 重放、心跳)。 |
| `GET /api/runs/:id/console` | 控制台视图:active?、pendingQuestion?、result?。 |
| `POST /api/runs/:id/console/input` | 一行控制台输入(`revive…`、`wake <agent>`、`kill <agent>`、或问题答案)。 |
| `POST /api/runs/:id/revive` | `{ recordID, reason }` → `reviveIdea`(未知/存活 → `409`)。 |
| `POST /api/runs/:id/wake` | `{ agentID }` → §7 唤醒路径(运行中/已死 → `409`)。 |
| `POST /api/runs/:id/kill` | `{ agentID }` → F15 定点关闭,级联整个子树(未知/已死 → `409`)。 |
| `GET /api/runs/:id/flags` | flag 确认队列:`{ flag?, pending, rejected }`(已结束的 run 也可读)。 |
| `POST /api/runs/:id/flags/accept` | `{ recordId }` → 确认待确认候选:置位 flag 并停摆(未知记录 → `409`)。 |
| `POST /api/runs/:id/flags/reject` | `{ recordId, reason? }` → 作废候选(默认理由 `no reason given`)并唤醒提交者。 |
| `POST /api/runs/:id/budgets` | 预算覆盖 → 重新解析,下一次准入生效。 |
| `POST /api/runs/:id/abort` | 根 `AbortController`,run 以 aborted 结束。 |
| `GET /api/settings` | 当前生效的 `ze-agentdev.json`(含路径、问题)。 |
| `PUT /api/settings` | 校验并原子重写 `ze-agentdev.json`(留 `.bak`)。 |
| `GET /api/skills` | 用户技能索引(含诊断)。 |
| `GET /api/skills/:name` | 单个技能正文。 |
| `GET /api/chat/sessions` | 对话页会话列表（标题 + 更新时间）。 |
| `POST /api/chat/sessions` | 新建空会话 → `201 { id }`。 |
| `GET /api/chat/sessions/:id/messages` | 会话历史（规整后的消息数组）。 |
| `POST /api/chat/sessions/:id/messages` | 发送消息（`{ text }`）→ SSE 流式回帧（`text`/`thinking`/`tool_start`/`tool_end`/`done`/`error`）。 |
| `POST /api/chat/sessions/:id/stop` | 中断该会话当前轮次。 |
| `DELETE /api/chat/sessions/:id` | 删除会话及其 JSONL 文件。 |
| `GET /api/platform` | 当前协调器、模型路由、题目/Flag/容器状态、run 历史和事件。 |
| `POST /api/platform/start` | 启动平台同步、环境准备、题目 run 调度和自动交 Flag。 |
| `POST /api/platform/stop` | 停止后续平台轮询与调度，不删除已有 run。 |
| `POST /api/platform/sync` | 立即同步题目、Flag 进度、题面和容器状态。 |
| `GET /api/platform/exercises/:id` | 读取一道题的当前协调状态。 |
| `POST /api/platform/exercises/:id/hint` | 显式购买/获取扣分 Hint，并投递给当前 run。 |
| `POST /api/platform/exercises/:id/start\|pause\|resume\|close\|restart` | 控制一道题的解题流程。 |

配置文件支持 `mode: "normal" | "platform"`。平台模式只接受 TSec Benchmark 固定 API 连接和中央协调策略；`platformModel` 完全可选。旧文件只要含有 `platform` 仍会推断为平台模式，但旧平台键会报错，必须迁移到 `baseUrl` 和 `benchmarkToken`。

`platform.maxConcurrentExercises` 可设置为 1–3，默认 3，决定同时处于运行或暂停状态的题目 run 数量。每道题可独立“暂停/恢复/终结/重新启动”：暂停会等待当前正在执行的回合收尾，然后禁止新调度，恢复仍使用原 run；终结会 abort 原 run 并关闭容器；重新启动从 focused 阶段创建新的 run ID。

题目生命周期 API 为 `POST /api/platform/exercises/:id/start|pause|resume|close|restart`。`close` 不等同于暂停，终结后的 run 不可恢复。

---

## 10. 运行产物

每个 run 落在 `<worktree>/.ctf/<runID>/`:

```
forest.json                          # run 清单(预算、树列表、flag、flag 确认队列)
trees/<root>/blackboard.json         # 该树全部记录(证据、死 idea + 死因、复活史)
trees/<root>/agents/<agentID>.json   # 每个 agent 的状态
trees/<root>/sessions/*.jsonl        # 每个 agent 的持久会话(复盘/取证)
writeup.md                           # 终局报告
exploit/  mirror/  source/  local-lab/   # agent 的产物分类目录
```

黑板即审计轨迹:带来源的观察、带证据引用的 claim、带 `alive`/`dead` 状态和 `death` 死因的 idea、以及每一次用户复活。历史 run 在 UI 中只读;归档的树永不自动恢复(复活归档树的种子由你决定,用 `revive`)。

---

## 11. Docker 攻击镜像

`ze-agent-attack:latest` = Kali Rolling 工具链(nmap、ffuf、sqlmap、nikto、hydra、john/hashcat、pwntools、impacket、gdb、binwalk、msfconsole、openvpn……)+ Node 24 + ze-agent。### Compose 一键起(攻击端 + 靶机同网)

工作区根目录自带 `docker-compose.yml`(agent + 靶机 + `ze-net` 网络)和
`workspace/ze-agentdev.json`(已预填,凭证留给你自己加):

```bash
docker compose up -d                    # 攻击端 + 可赢靶机
docker compose up -d --profile hard     # 再加死局靶机
# 浏览器 → http://127.0.0.1:4317,按提示输入 bearer token
#   (默认 ZE_WEB_TOKEN:ze-local-ctf-2026-change-me,建议自己设一个)
docker compose down                     # 运行产物保留在 ./workspace/.ctf
```

姿势说明:supervisor 在容器内绑 `0.0.0.0`(端口发布在任何 Docker 主机上都有效,
不只是 Docker Desktop),应用对 `/api/*` 强制 bearer token,宿主只发布到
`127.0.0.1`——局域网摸不到控制面。

代码变更后重建:

```bash
sh packages/ze-agent/scripts/pack-attack-deps.sh
sh packages/ze-agent/scripts/fetch-wsrx.sh   # 下载 wsrx CLI 包(每台机器一次)
docker build -t ze-agent-attack -f packages/ze-agent/Dockerfile.attack packages/ze-agent
```

打靶运行,只挂载工作区:

```bash
docker run --rm -it --cap-add NET_RAW --cap-add NET_ADMIN \
  -v "$PWD:/workspace" -w /workspace \
  ze-agent-attack --serve                    # 或:ze-agent-attack --target <url>
```

- **VPN 靶场(HTB/THM)**:openvpn 在**容器内**起——加 `--device /dev/net/tun`(上面的 caps 本来就是 nmap 需要的)。
- **reverse shell**:映射监听端口 `-p 9000:9000`,回连地址填**宿主机** IP。
- **凭证**:随挂载的 `ze-agentdev.json` 传入,或 `-e ZE_KIMI_TOKEN`;**绝不**把 token 打进镜像。

---

## 12. 分享 ze-agent 给他人

| 方式 | 你提供 | 对方需要 |
| --- | --- | --- |
| 二进制 | `ze-agent(.exe)` + `ze-agentdev.example.json` | 把示例改名为 `ze-agentdev.json`,填**自己的**凭证;可选 `~/.ze-agent/skills/`。然后 `ze-agent --serve`。 |
| Docker 镜像 | `docker save ze-agent-attack \| gzip > ze-agent-attack.tar.gz` | `docker load` 后 `docker run … ze-agent-attack --serve`。含完整工具链。 |

给对方的三条须知:凭证**各用各的**(绝不分享 token);只在授权目标上使用,且在容器或专用一次性机器里跑(ze-agent 无沙盒——scope 钩子是合规闸,不是沙箱);同机多实例记得改 `webPort`。

---

## 13. 安全、Scope 与合规

- **仅限授权目标。** intake 让 scope 显式化并经确认;生成的 idea 不得发明新目标;`tool_call` 策略钩子会拦截目标主机超出已确认 scope(域名/IP/CIDR,允许子域)的 agent 命令。
- **无沙盒。** ze-agent 以启动用户的权限执行工具。真实靶机请用攻击容器或专用一次性机器。
- **黑板完整性。** agent 永不读写 `.ctf/` 文件(同一钩子拦截);orchestrator 是唯一写者。
- **flag 证明必须匹配题目模式。** 有 Target 时必须远程证明;无 Target 时必须有本地命令输出;占位 flag 永不作数。终局阶段会再次复核。
- **网络暴露。** web 控制面默认绑 `127.0.0.1`;绑定其他地址必须显式 host 旗标 + ≥16 位 bearer token。

---

## 14. 故障排查与常见问题

**`no live model configured`** —— 没找到 token。在 `ze-agentdev.json` 配置 `credentials`/`token`(或 `ZE_KIMI_TOKEN`),检查 `baseUrl`,确认凭证文件未过期。

**run 闲着没有新记录** —— 停滞的链会被巡逻自动唤醒(最多等一个 `patrolIntervalSec`)。也可以手动唤醒指定 agent:控制台输入 `wake t1/a2`,或用唤醒表单。

**某条链在死胡同里烧预算** —— 定点关闭它:CLI 或控制台输入 `kill t1/a2`,或用森林页唤醒表单旁的关闭表单(需二次确认)。关闭会级联整个子树并中止运行中的回合;`revive` 可逐个救回被杀的记录。

**日志里出现 `parse failure` / salvage retry** —— 某轮没有用 `submit_turn_result` 收尾时,引擎会先在同一会话追加一次提醒。超时/供应商错误会先尽力压缩上下文,再在同一 harness 中续跑(`maxAgentRespawns` 次),保留已做工作;只有最终失败后的下一轮才创建新会话。

**wake 返回 `circuit open`** —— 该 agent 的连续失败次数已达到 `maxConsecutiveAgentFailures`(默认 3)。idea 仍是**存活但受阻**,但巡逻不会再推荐或唤醒它。应改种新树或带新方向 revive 死 idea;之后成功一轮会把失败计数清零。

**`submit_turn_result` 返回被拒条目** —— 按 collection/index 的原因修正,并在同一轮重新提交。第三次提交会强制结束,但最后 payload 中合法的条目仍会保留。

**4317 端口被占** —— 另一个 ze-agent 实例占着 web 端口;改 `webPort`。

**Windows 说明** —— Git Bash 可用;`sleep` 类命令兼容 PowerShell;9p 挂载的工作区按设计使用直写保存黑板。

**冤枉死了一条好链** —— 这正是 `revive` 的用途:CLI、控制台输入行或死卡片按钮,`revive <recordID> <理由>`。复活不级联,且会写进最终 writeup。

**token 存在哪?** 只在你的 `ze-agentdev.json`(`token`)或它指向的凭证文件里——绝不进运行产物、黑板或二进制。
