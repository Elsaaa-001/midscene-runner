# midscene-runner

DACT 前端自动化拨测，基于 [Midscene.js](https://www.midscenejs.com/) 的 JS 接口。分两条流程：

- **主流程**：加入房间 → … → 提交录音 → 领取下一条目，9 步跑完一条完整采集。
- **次流程**：公共前缀（主流程第 1～7 步）+ 录音中操作剧本（暂停、继续、重录、断网），按场景编排，最后收敛到提交录音。

两条流程都需要两个采集员账号协同：COLLECTOR_A 发起操作，COLLECTOR_B 确认。进入房间后的所有步骤都要求两人同时在房间内。沙箱房间为「无 Host 双采集员」形态，所以重录也需要对方确认。

## 目录结构

```
midscene-runner/
├── .env.example         # 环境变量模板（复制为 .env 填写真实值）
├── scripts/
│   ├── probe.js         # 主流程调度脚本：一个进程同时控制 A、B，执行 9 步并写记录
│   ├── fake-mic.js      # 虚拟麦克风注入（quiet / guided / speech 三种模式）
│   └── secondary/       # 次流程（独立于 probe.js，两边互不 import）
│       ├── run.js         # 入口：按 --scenario 选场景并执行
│       ├── scenarios.js   # 场景配置表（S1～S6）
│       ├── prefix.js      # 公共前缀：主流程第 1～7 步，次流程独立维护一份
│       ├── ops.js         # 录音中操作：暂停、继续、重录、断网、提交
│       ├── dom.js         # DOM 读取与点击、页面文案常量
│       ├── runtime.js     # actor 创建、登录、页面重绑、轮询
│       └── config.js      # 环境变量、超时、记录路径
├── midscene_run/        # 运行产物（自动生成，不提交 git）
│   ├── records/
│   │   ├── probe_steps.jsonl       # 主流程每步记录
│   │   └── secondary_steps.jsonl   # 次流程每步记录
│   └── report/          # Midscene HTML 报告，A、B 各一份
└── artifacts/           # 失败截图
```

次流程不 import `scripts/probe.js`，公共前缀也单独写了一份：改次流程不会影响主流程。代价是前缀逻辑有两份，前端改版时两边都要改。

## 运行

所有命令都在 `midscene-runner/` 目录下执行。

```bash
npm install
cp .env.example .env     # 填写模型 key、DACT_BASE_URL、PROBE_TOKEN_A、PROBE_TOKEN_B
npx midscene model verify

# 主流程
npm run probe:headed     # 有头模式，调试用
npm run probe            # 无头模式

# 次流程（--scenario 必填，见下方场景表；加 --headed / --debug 调试）
node scripts/secondary/run.js --scenario=S1
node scripts/secondary/run.js --scenario=S3 --debug
```

## 主流程

| # | 步骤 | 执行方 |
|-|-|-|
| 1 | 加入房间 | A、B 各自登录 |
| 2 | 选择批次 | A、B |
| 3 | 进入房间 | 双方席位都显示在线后，A、B 点击进入 |
| 4 | 确认数据授权 | A、B |
| 5 | 编辑设备信息 | A、B |
| 6 | 完成前检 | A、B |
| 7 | 开始录音 | A 发起，B 确认 |
| 8 | 提交录音 | A 发起，B 确认 |
| 9 | 领取下一条目 | A 发起，B 确认 |

步骤定义在 `scripts/probe.js` 的 `STEPS` 中。9 步里只有两步调模型，其余 7 步是 DOM 操作，前端改版时改的东西不一样：

| 步骤 | 实现方式 | 改版时改什么 |
|-|-|-|
| 2 选择批次 | 操作由模型执行（领取范围下拉框没有 testID / role，只能靠视觉定位），断言是 DOM 软断言 | `aiAct` 的提示词（`probe.js:60`） |
| 4 确认数据授权 | 模型判断弹窗是否出现、勾选并确认 | `aiBoolean` 和 `aiAct` 的提示词（`probe.js:89`、`:92`） |
| 其余 7 步 | DOM 操作，不调模型 | 文案常量和选择器，见下 |

DOM 步骤要改的是两类东西：

- **文案常量**：`SEAT_ROLE`、`ROOM_BTN`、`STATUS_TEXT`、`DIALOG_TITLE`、`PREFLIGHT_TEXT`、`SETUP_*` 等，取自 dact-app 的 i18n（`room-copy-tables/zh-CN.ts`、`en-US.ts`、`task-room-flow-copy.ts` 等）。每个常量都是中英文两种写法的数组，前端改文案时同步这里。
- **选择器**：`#in-page-room-root`（录音房间）、`[data-testid="room-dialog-scrim"]`（弹窗）、`[data-testid="seat-roster"]`（席位卡片）、`[data-testid="claim-panel"]`（进入房间面板）、`[data-testid="member-enter-<room_id>"]`（可加入房间列表的进入按钮）等。

确认弹窗 30 秒内无人确认会被服务端作废，所以开始录音、提交录音、领取下一条目这些带确认的步骤必须用 DOM 轮询 + 真实点击，不能改回模型。

次流程的前缀（`scripts/secondary/prefix.js`）是同样的结构，也是这两步调模型，改版时两边都要改。

## 次流程

公共前缀是主流程第 1～7 步（加入房间 → 选择批次 → 进入房间 → 确认数据授权 → 编辑设备信息 → 完成前检 → 开始录音），第 7 步之后按场景编排录音中操作，最后收敛到提交录音。每个操作单独记一个 step。

| 场景 | flow | 步数 | 剧本 | 实跑状态 |
|-|-|-|-|-|
| S1 | `secondary_pause_resume` | 11 | 录音 → 暂停 → 等 3s → 继续 → 录满最短时长 → 提交 | 已通过 |
| S2 | `secondary_pause_resume` | 15 | 暂停/继续 × 3 轮（每轮录 10s、停 3s）→ 提交 | 已通过 |
| S3 | `secondary_rerecord` | 12 | 暂停 → 继续 → 重录（两次确认）→ 录满最短时长 → 提交 | 已通过 |
| S4 | `secondary_rerecord` | 18 | 暂停/继续 ×2 → 重录 → 暂停/继续 ×2 → 提交 | 未实跑 |
| S5 | `secondary_offline` | 11 | B 断网 10s → 等重连 → 继续 → 提交 | 已通过 |
| S5B | `secondary_offline` | 11 | B 断网 25s → 等重连 → 继续 → 提交 | 已通过 |
| S6 | `secondary_offline` | 11 | A（发起方）断网 25s → 等重连 → 继续 → 提交 | 已通过 |

场景定义在 `scripts/secondary/scenarios.js`，每项是 `{ flow, description, options, build(options) }`，`build` 返回步骤数组。新增场景在这里加一项，操作实现放 `ops.js`。

### 交互机制（决定脚本怎么写）

| 操作 | 发起 | 对方确认 | 关键约束 |
|-|-|-|-|
| 暂停 | A 点「暂停 / Pause」 | 不需要 | 仅 `phase === recording` 时可用 |
| 继续 | A 点「继续 / Resume」 | B 在「准备好继续了吗？/ Ready to resume?」点「确认继续 / Confirm resume」 | 需双方 allReady、无 pending 请求、无人重连中 |
| 重录 | A 点「重录 / Re-record」 | B 先确认「丢弃本轮并重新录制？」，A 自动发起新一轮后 B 再确认「确认开始」 | 重录后已录时长归零，须重新录满最短时长 |
| 断网 | 对 A 或 B 的 page 断网 N 秒 | 不需要 | 服务端检测到断连后自动暂停全员 |

两个要点：

- **暂停时间不计入已录时长**，所以暂停/继续可反复做，只有重录会清零。
- **发起方被自动确认、不弹窗**，但房间会显示「等待确认：重录 · 1/2 · N 秒」。这期间绝不能重复点按钮——重复发起会把已成功的那一轮再次打断（踩过）。脚本识别 `AWAITING_CONFIRM` 后只等不点。

### 实测结论

- **最短录制时长 2 分钟，但提交按钮不等录满就可用**（实测录约 15 秒即可点）。所以脚本自己用 `createRecordClock()` 累计录音中时长，提交前补足到 120 秒，而不是只等按钮可用。补足放在 step 的 `before` 里，不计入该步耗时。
- **断网 10s 不触发服务端断连暂停，25s 会触发**（心跳 15s）。10s 时对方不出现「已暂停」，脚本按软断言记告警，不算失败。
- **断连暂停的原因文案按角色名动态生成**：`Waiting for Recorder B to reconnect with the same recording.`，所以 `DISCONNECT_REASON` 用正则匹配而非固定字符串。
- **重连时长不可控**，只能控断网时长；恢复后等重连提示消失再继续。

## 每步记录

主流程写 `midscene_run/records/probe_steps.jsonl`，次流程写 `secondary_steps.jsonl`，一行一条 JSON，schema 相同：`run_id`、`flow`、`step_index`、`step`、`status`、`error_type`、`duration_ms`、`started_at`、`region`、`browser`、`error_msg`、`artifact`、`warnings`。

`flow` 区分流程，统计时按它过滤：主流程为 `main`，次流程为 `secondary_pause_resume` / `secondary_rerecord` / `secondary_offline`。次流程的成功率、耗时要和主流程分开统计。

- 某一步失败后，后续步骤记为 `skipped`。
- `error_msg` 前缀 `[A]` 或 `[B]`，标明失败的一方。
- `error_type`：`assertion`、`timeout` 计入稳定性；`env`（模型服务、网络）和 `script` 不计入。
- `warnings` 是软断言告警（如断网未触发暂停、重录后计时未归零），不影响 `status` 和流程结果。

## 注意事项

- **登录**：第一步把 token 写入 localStorage 的 `molar-tool-gui:auth-token` 后刷新页面。
- **保持在线**：整个流程结束或失败后，才同时关闭 A、B 的浏览器上下文。
- **在线判断**：只看席位卡片里名字下方的"在线 / online"文字，页面有中英文两种界面。
- **选房**：A、B 必须进同一间房。由 B 先选定房间（只挑「2 个空位」的，只剩 1 席的另一方进不来），A 严格用这一间、不回退到自己列表的第一个——两人的可加入列表不一样，回退会导致各进一间房。
- **不重试**：失败即结束本次运行。
- **麦克风**：自动允许麦克风权限，并使用虚拟音频设备。确认弹窗要求双方麦克风都开着。
- **确认弹窗 30 秒过期**：所有确认流程必须用 DOM 轮询 + 真实点击快速响应，不能调模型。
- **模型**：第三方 OpenAI 兼容接口，`MIDSCENE_MODEL_FAMILY=gpt-6`，模型 `gpt-6-sol`。只有「选择批次」和「确认数据授权」两步用模型，其余全是 DOM 操作。
- **沙箱环境**：提交录音不影响线上数据。

## 已知问题

- **批次条目会被跑完**：连跑 4 轮左右会出现 `This batch has no items left`，等 3～5 分钟恢复。次流程按约每 8 分钟一次调度，若和主流程共用批次，条目消耗需留意。
- **跑崩会留下需人工清理的房间**：运行在录音中断掉时，房间可能卡在 `Round failed`（提示本地 WAV 缺失、要求重录）。因为每次运行新建浏览器上下文，上一轮草稿在已销毁上下文的 OPFS 里取不到，重录又要求有完整草稿，于是死锁，需要从管理端释放成员。目前没有「进房前自愈」逻辑。
- **残留席位**：异常退出可能留下占席。页面上点 `Leave room` 可退自己的席位，不影响另一席。
