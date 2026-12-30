# 注意力条 · Agent 接口

对 Codex、脚本或你自己：**不用点界面**也能读写这条注意力条。数据最终都落在同一个本机 `data/state.json`，悬浮窗会通过 SSE 实时更新。

## 最快：命令行（推荐给 Codex）

在项目目录执行（Codex 可以直接调用自己的 shell）：

```powershell
# 看全部线程
node cli/attention-bar.mjs list

# 速记只需要标题，POST /api/v1/tasks 也允许省略 next
node cli/attention-bar.mjs add "周末整理错题"

# 新建一条待做线程（当前已有一条时不会抢走「当前」）
node cli/attention-bar.mjs add "给实验报告补一张表" `
  --next "画出五种数据冒险的转发路径" `
  --module "操作系统课设" `
  --stopped "正文已完成"

# 改已有线程的下一步 / 标题 / 停在这里 / 模块
node cli/attention-bar.mjs edit ab-xxxx --next "先跑通一个最小用例"

# 设为当前 / 放回待做 / 完成 / 恢复
node cli/attention-bar.mjs start ab-xxxx
node cli/attention-bar.mjs stop
node cli/attention-bar.mjs done ab-xxxx
node cli/attention-bar.mjs reopen ab-xxxx

# 删除（必须 --yes） / 重置演示 / 清空
node cli/attention-bar.mjs rm ab-xxxx --yes
node cli/attention-bar.mjs reset --yes
node cli/attention-bar.mjs clear --yes

# 给程序读的 JSON
node cli/attention-bar.mjs list --json
node cli/attention-bar.mjs state --json
```

- `id` 可传完整 id，也可传唯一前缀（如 `ab-8b77`）。
- `--json` 可以放在任意位置。出错时退出码非 0；用法错误的退出码为 2，stderr 有中文说明。
- 如果你只改了一个字段，**不要**发整个 state；用 `edit` 或 `PATCH`，避免覆盖并发的别的修改。
- 任何业务命令都会自动拉起本地后端（127.0.0.1:47821），不需要先手动启动；退出命令后后端继续在后台运行。

## 推进步骤

```powershell
node cli/attention-bar.mjs advance ab-xxxx --next "整理位置编码笔记"
node cli/attention-bar.mjs advance ab-xxxx --later
node cli/attention-bar.mjs history ab-xxxx --json
node cli/attention-bar.mjs undo ab-xxxx   # 定向：撤销该线程最近一步
node cli/attention-bar.mjs undo           # 全局：撤销最近一次状态变更
node cli/attention-bar.mjs advance ab-xxxx --finish
```

| 端点 | 操作 |
| --- | --- |
| POST /api/v1/tasks/:id/advance | 三选一，传 `{"next":"…"}`、`{"later":true}` 或 `{"finish":true}`。当前步骤非空且线程未结束时才可推进 |
| GET /api/v1/tasks/:id/history | 返回 `{id,history}`，按发生顺序列出步骤和完成时间 |
| POST /api/v1/tasks/:id/undo | 默认撤销最近一步，恢复原来的 next 和 stoppedAt。传 `scope:"completion"` 仅撤销直接归档，保留推进记录。可选 `restoreActive:true` 仅在空闲时恢复当前线程 |
| POST /api/v1/undo | 全局撤销最近一次 state 变更（见下节）。可选 `expectedRevision`；返回 `{state,undone,remaining}` |

推进和定向撤销这两个 POST 都可带 `expectedRevision`，冲突返回 409。写成功返回 `{state,task}`，只增加一次 revision。推进后原步骤写入 stoppedAt，稍后再想或记录最后一步时清空 next。继续推进保持原有焦点，暂存和结束只释放目标线程自身的焦点。直接 `done` 和拖入已完成仅归档，不推断当前步骤已执行。

状态中可选的 `history` 数组包含 `step`、`completedAt`、`previousStoppedAt`、`next` 和 `outcome`，只允许通过推进和撤销修改。缺少该字段等同于空记录。

## 通用撤销（`POST /api/v1/undo`）

桌面窗口里的 `Ctrl+Z`（mac `Cmd+Z`）走的就是这个接口。它撤销**最近一次会改变 state 的提交**，恢复提交前的完整 state（activeId、任务、history、done），然后 revision 继续 +1；可以连续调用，直到没有快照（409，`没有可撤销的操作。`）。撤销本身不会再次进入撤销栈。

- 所有 mutation 都入栈：新建、编辑、设为当前、放回待做、推进/稍后/结束、完成/恢复、删除、重置演示、清空，以及 Agent 的 CLI/HTTP 修改。严格 LIFO：更晚的编辑或切换会先被撤销，不会跳过它覆盖；要回到更早状态，继续调用即可。
- `undo` 栈持久化在 `data/undo.json`（最多 40 步），后端重启后仍在；`data/state.json` 仍是唯一权威数据。`clear` / `reset` 也可撤销。
- 从旧版本升级后第一次启动若还没有 `undo.json`，会把 `state.json.bak` 当作“上一步操作”放入栈一次（若备份等于当前 state 则不放入），所以升级前的最后修改也可立即撤销。
- 同一个文本字段一次聚焦编辑会话（多次自动保存）可带同一个 `X-Attention-Undo-Group: <id>` 请求头，合并为一步；一个复合拖动（已完成 → 正在做由 PATCH + PUT 两次调用）也用同一个 group。`<id>` 限 120 个 `[A-Za-z0-9_.:-]` 字符。其它单次请求默认各为一步；无变化的 PATCH 不占撤销步。
- 可选请求体 `{"expectedRevision": N}`：若当前 revision 不是 N 返回 409；桌面快捷键不传它，以总是撤销最新变更。
- 旧的 `POST /api/v1/tasks/:id/undo` 仍保留为「定向撤销该线程最近一步」的历史操作，不读/不弹全局撤销栈；它本身也是一次普通 state 变更，会进入全局栈。

## HTTP API

- Base URL：`http://127.0.0.1:47821`
- 只需要本机访问；没有账号、token 或网络请求。
- 所有写请求必须带 `Content-Type: application/json`。
- 自描述目录：`GET /api/v1`（每个端点、字段和限制都能从那里读到）。

### 读

```powershell
curl.exe http://127.0.0.1:47821/api/v1/health
curl.exe http://127.0.0.1:47821/api/v1/state
```

`state` 形状：

```json
{
  "version": 1,
  "revision": 12,
  "activeId": "ab-os",
  "tasks": [
    {
      "id": "ab-os",
      "title": "RISC-V 五级流水线：补 forwarding 单测",
      "module": "操作系统课设",
      "stoppedAt": "EX/MEM 数据冒险的第 3 个用例失败，x5 的值不对。",
      "next": "打印 MEM 级转发选择信号，对照预期波形。",
      "done": false,
      "createdAt": 1798617101391
    }
  ]
}
```

- `activeId` 是唯一「当前」线程的 id，或 `null`。
- `revision` 每次成功变更加 1；写请求返回的 `state.revision` 是权威版本。
- 响应统一包在 `{ "state": ... }` 里；创建/编辑单个任务的响应还会带 `"task"`。

### 写

```powershell
# 新建；当前存在时是待做；activate:true 或当前为空时成为当前
curl.exe -X POST http://127.0.0.1:47821/api/v1/tasks `
  -H "Content-Type: application/json" `
  -d '{"title":"补一个小测试","next":"先跑通一个用例","module":"工具","stoppedAt":"想好要测什么了"}'

# 局部编辑（只发要改的字段）；done:true 完成，done:false 恢复
curl.exe -X PATCH http://127.0.0.1:47821/api/v1/tasks/ab-xxxx `
  -H "Content-Type: application/json" `
  -d '{"next":"新的下一步"}'

# 设为当前；id:null 表示放回待做
curl.exe -X PUT http://127.0.0.1:47821/api/v1/active `
  -H "Content-Type: application/json" `
  -d '{"id":"ab-xxxx"}'

# 删除 / 重置 / 清空
curl.exe -X DELETE http://127.0.0.1:47821/api/v1/tasks/ab-xxxx -H "Content-Type: application/json"
curl.exe -X POST http://127.0.0.1:47821/api/v1/reset -H "Content-Type: application/json" -d '{}'
curl.exe -X POST http://127.0.0.1:47821/api/v1/clear -H "Content-Type: application/json" -d '{}'
```

JSON 里的中文字符直接用 UTF-8 即可；PowerShell 下注意用 `curl.exe`（不是 `curl` 别名）并统一用单/双引号规则。

### 实时变化

`GET /api/v1/events` 是 SSE：

```text
event: state
data: {"state":{...完整 state...}}
```

连接建立时会先推一次当前 state；之后每次成功变更（无论来自悬浮窗还是 HTTP/CLI）都会推一份新快照。悬浮窗开着时，Agent 修改无需刷新就能出现。

### 错误

错误响应是 `{"error":{"code":"...","message":"..."}}`：

- `400` 字段/格式不合法（例如缺 `title`、`next` 太长）；
- `404` 任务不存在；
- `415` 写请求不是 `application/json`；
- `413` 请求体过大；
- 本机绑定：服务只监听 `127.0.0.1`，非 localhost Host 头会被 `403` 拒绝。

## 数据与生命周期

- 文件：`data/state.json`（权威数据）、`data/state.json.bak`（上一版）、`data/undo.json`（全局撤销快照栈）、`data/runtime.json`（pid/port）。
- **不要直接编辑 data 文件**；用 CLI / API，这样一份保存走磁盘原子替换，悬浮窗与其它 Agent 也能同步看到。
- 每次变更都会写盘；关闭 DSH、关闭悬浮窗、重启电脑都不影响文件。系统重启后，下次打开悬浮窗或执行任何 CLI 命令会重新拉起后端并读回数据。
- 后端状态：`node cli/attention-bar.mjs backend status|start|stop`。
- 默认端口 47821；需要改端口时在启动后端/CLI/悬浮窗前设置 `ATTENTION_BAR_PORT`（一般不需要）。

## 新窗口 / 并发

当前是单用户、单窗口 MVP：后端单进程串行写盘；悬浮窗只 PATCH 变化的字段。多个进程同时修改同一字段按最后一次成功写入为准。`data/undo.json` 是供最近操作回退的有限快照栈（LIFO，40 步），不是完整版本历史，也不做自动冲突合并；需要精确并发保护时给 `POST /api/v1/undo` 传 `expectedRevision`。
