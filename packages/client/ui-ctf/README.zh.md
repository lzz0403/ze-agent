# @deepseek-ai/dsh-client-ui-ctf

[English](README.md) | 中文

这是基于 DeepSeek Harness 原生组件实现的比赛平台独立页面。

选择已注册的平台、填写总调度器工作区，然后点击“同步题目”。Host 端适配器会读取当前比赛，返回不含凭据的预览，再启动或恢复一个总调度器，以及每道题各一个攻击专家 Session。不需要手写 JSON，也不需要填写清单路径。

Cyber Arena 凭据始终留在 Host 端。浏览器只能得到就绪状态、缺少的环境变量名、题目元数据和比赛状态。系统会在总调度器工作区保留 `.ze-contest-manifest.json`，用于恢复和审计。

平台下拉框是动态的：以后通过 `ctx.zeCtf.registerPlatform()` 注册的可发现平台会自动出现，无需开发另一套比赛页面。

## Model Experience

### 比赛启动

#### What the model sees

启动比赛会创建一条含比赛元数据的总调度任务，并为每道题创建一条严格限定范围的初始任务。平台凭据和仅供浏览器展示的预览状态对模型不可见。

#### Token effect

初始总调度任务和题目任务各增加一次输入 Token。同步、预览、加载或刷新浏览器页面不会增加模型 Token。

#### KV Cache effect

稳定的总调度器和攻击专家角色指令可作为复用前缀；比赛标题、题目元数据和工作区路径位于这些前缀之后。

页面继续使用 DSH 原生布局、菜单、按钮、状态组件、Session 跳转和响应式行为。

## Known Limitations and Deferred Work

- 平台环境变量必须在 Host 启动前注入。
- 浏览器状态采用显式刷新，而非实时推送。
- 已使用的总调度器工作区会固定绑定首次创建的比赛和平台。
