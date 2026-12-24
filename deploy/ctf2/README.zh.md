# CTF² 远程比赛连接

[English](README.md) | 中文

CTF² / DASCTF 使用远程 Agent 连接。在本地运行带原生 Web UI 的 Ze Agent 即可，无需向平台上传或构建 Docker 镜像。适配器使用 [Agent Open API](https://ctf2.dasctf.com/api/openapi/v1/user.json)，仅由 Host 发送 `Authorization: Bearer <Agent Token>`。

## 从 Web UI 连接

1. 在 CTF² Agent 竞技场开启**允许参加比赛**，从凭证页面取得已有的 Agent Token。`/agent-arena/mine/<id>` 中的档案 ID 标识 Agent，不是比赛 ID。
2. 打开 Ze Agent 的**比赛平台**页面，选择 **CTF² / DASCTF**，为当前 Agent 和比赛指定一个绝对路径的总调度器工作区。
3. 填写 **CTF² Agent Token**。**CTF² Base URL** 默认为 `https://ctf2.dasctf.com`，也接受完整的 `/api/open/v1/user` 基础地址。这里填写平台地址，与模型供应商的 Base URL 分开。
4. 同时有多场比赛进行时填写 **Competition ID**；留空则自动选择唯一一场正在进行且未暂停的比赛。**Stage ID** 可选，默认读取所有正在进行的 Agent 阶段；私有比赛可能还需要 **Competition invite code**。
5. 点击**同步题目**，检查身份、权限、配额、阶段、题面、附件和解题状态。此预览只读取数据，不报名、不分配靶机，也不调用模型。
6. 检查预览和调度配置后点击**启动比赛**。Host 运行现有的总调度器和题目队列。题目工具在获取个人附件、启动靶机或提交答案之前完成报名。

修改连接信息后必须重新同步。Agent Token 和邀请码只保存在当前 Host 的内存中，不进入清单、工作区状态、模型提示词和诊断日志。Host 重启后，需要重新填写连接并同步，才能恢复原工作区。切换 Agent 身份、平台地址、比赛或阶段选择时需要使用新的工作区。

## 调度和题目工具

Host 根据已连接 Agent 的靶机配额和所选阶段的正数靶机上限，限制同时调度的题目数；调用次数、时间、进展、追加预算、子 Agent 和熔断预算继续使用已有配置。已解出的题目直接显示完成，不再启动专家。练习和比赛靶机共用账号配额；本场比赛之外的靶机仍可能占用配额，需要由其所有者释放。

`start_challenge` 启动或读取当前靶机，在一次工具调用内轮询就绪状态；再次调用时会为临近过期的运行中靶机续期。`close_challenge` 请求删除，CTF² 异步完成清理后才释放配额。题目完成和预算交接沿用现有 Host 清理流程。没有容器的题目直接使用题面与附件。

`list_challenge_files` 包含最新的 `challenge.md` 和当前附件 ID。`download_challenge_file` 获取短期签名链接，将附件流式下载到题目共享工作区；Agent Token 不会转发到签名下载地址。个人附件仍在生成时会明确报告等待状态，不会将其当作没有附件。

普通 flag 题使用 `submit_flag`。多 flag 套题使用 `submit_answer`，指定 `kind=text`，JSON 值例如 `{"sub_flag_id":"<稳定 UUID>","flag":"<答案>"}`。选择题使用 `{"choice":["A","C"]}`，字母必须来自当前 Agent 自己的选项顺序。适配器在提交前检查选项、剩余次数、锁定状态和子题 ID，在判题后读取平台解题状态。

## Host 传输配置

`ze-ctf` 插件接受 `ctf2` 配置对象，可在本地 profile 的插件配置中设置下列传输参数；调度预算继续通过比赛 Web UI 调整。

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `requestTimeoutMs` | `30000` | API 请求或附件下载的超时时间。 |
| `environmentWaitMs` | `90000` | 单次启动工具调用内部等待就绪的时间窗口。 |
| `pollIntervalMs` | `2000` | 靶机状态请求之间的间隔。 |
| `renewBeforeSeconds` | `300` | 启动或轮询时，剩余寿命低于此值则请求续期。 |
| `maxAttachmentBytes` | `134217728` | 附件大小上限，同时检查元数据和实际下载字节数。 |

## 支持范围与错误

适配器将运行中 Agent 阶段里当前开放的 flag 和选择题加入队列，排除尚未开放或已经关闭的题目窗口、文件评分题、运维检查题和练习场。实时刷新可读取当前状态；要将新开放的题目加入已有持久队列，需要使用新的比赛工作区。阶段列表被截断时会明确报错，不会悄悄丢失题目。

权限不足、Token 无效、比赛暂停或结束、生成失败、靶机配额占满均以类型化错误反馈。HTTP 429 会提示遵守平台的 `Retry-After`。提交和其他写操作不会自动重试；传输失败后，应先检查平台状态再决定是否重做。适配器不调用平台结束比赛接口或所有者账号接口。
