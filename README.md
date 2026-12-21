# midscene-runner

DACT 主流程前端自动化拨测，基于 [Midscene.js](https://www.midscenejs.com/) 的 JS 接口。

主流程需要两个采集员账号协同：COLLECTOR_A 执行完整主流程；COLLECTOR_B 与 A 一起完成进房前的步骤和数据授权确认，并在 A 发起开始录音、提交录音、领取下一条目时确认。进入房间后的所有步骤都要求两人同时在房间内。

## 目录结构

```
midscene-runner/
├── .env.example         # 环境变量模板（复制为 .env 填写真实值）
├── scripts/
│   └── probe.js         # 调度脚本：一个进程同时控制 A、B，执行 9 步主流程并写记录
├── midscene_run/        # 运行产物（自动生成，不提交 git）
│   ├── records/probe_steps.jsonl   # 每步记录
│   └── report/          # Midscene HTML 报告，A、B 各一份
└── artifacts/           # 失败截图
```

## 运行

所有命令都在 `midscene-runner/` 目录下执行。

```bash
npm install
cp .env.example .env     # 填写模型 key、DACT_BASE_URL、PROBE_TOKEN_A、PROBE_TOKEN_B
npx midscene model verify

npm run probe:headed     # 有头模式，调试用
npm run probe            # 无头模式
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

步骤和提示词定义在 `scripts/probe.js` 的 `STEPS` 中。前端改版时，改对应步骤的自然语言描述即可。

## 每步记录

每次运行向 `midscene_run/records/probe_steps.jsonl` 追加 9 条记录，一行一条 JSON，字段见方案文档第三节：`run_id`、`flow`、`step_index`、`step`、`status`、`error_type`、`duration_ms`、`started_at`、`region`、`browser`、`error_msg`、`artifact`。

- 某一步失败后，后续步骤记为 `skipped`。
- `error_msg` 前缀 `[A]` 或 `[B]`，标明失败的一方。
- `error_type`：`assertion`、`timeout` 计入稳定性；`env`（模型服务、网络）和 `script` 不计入。

## 注意事项

- **登录**：第一步把 token 写入 localStorage 的 `molar-tool-gui:auth-token` 后刷新页面。
- **保持在线**：整个流程结束或失败后，才同时关闭 A、B 的浏览器上下文。
- **在线判断**：只看席位卡片里名字下方的"在线 / online"文字，页面有中英文两种界面。
- **不重试**：失败即结束本次运行。
- **麦克风**：自动允许麦克风权限，并使用虚拟音频设备。
- **模型**：第三方 OpenAI 兼容接口，`MIDSCENE_MODEL_FAMILY=gpt-6`，模型 `gpt-6-sol`。
- **沙箱环境**：提交录音不影响线上数据。
