# 一线 · 桌面演示版

- `app/` 是 Electron 悬浮窗和本地字体，`backend/` 是本机 HTTP 服务与测试，`cli/` 是命令行入口。
- `docs/` 放接口文档，`screenshots/` 仅存演示数据截图，`scripts/` 放桌面验收脚本。
- 不提交 `data/`、`node_modules/`、日志、凭据和测试临时目录。保留字体许可。
- 操作任务前先执行 `node cli/attention-bar.mjs list`。只通过 CLI 或 HTTP 读写任务，不手改运行时文件。
- 运行 `npm test` 验证后端。界面和 CLI 验收会重置数据，只能使用独立临时目录和端口 47822，不能连接日常使用的 47821。
