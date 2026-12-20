# PAhub 与 NB Workbench 数据共享

本仓库已接入 NB Workbench 的公司工作日历和船舶建造节点。日历与船期仍由 NB Workbench 统一维护，PAhub 只按授权读取。

## 环境变量

仅在 `AUTH_MODE=kjx` 时启用。不设置时保持原有功能。

| 变量 | 说明 |
|---|---|
| `NBW_SERVICE_URL` | NB Workbench 内网地址，只写 origin，如 `http://127.0.0.1:8791`。HTTP 仅允许本机地址 |
| `KJX_INTERNAL_URL` | KJX Auth 内网服务地址，默认 `http://127.0.0.1:8090` |
| `KJX_CLIENT_ID` / `KJX_CLIENT_SECRET` | PAhub 的服务客户端凭据，需要 `calendar:read` 和 `ship-schedules:read`，允许 audience `nbworkshop` |

凭据只放在服务端环境，不进入前端、日志或项目备份。

## 行为

- 服务端启动时读取公司日历，此后每 5 分钟同步一次，最新快照持久化在 SQLite。接口失败时沿用上次成功快照并标记 stale；从未同步成功时按周一至周五计算并提示缺年。
- 公司日历只影响后续进入 Reviewing 的图纸，不自动改写已有截止日。手动 Fix Deadline 使用同一日历。
- Config 页面可查看日历年份、假期区间和补班日，并可手动刷新；KJX 模式下项目节假日只读。
- Project Summary 可逐船绑定 NB Workbench 船舶。绑定保存稳定船舶 ID，已绑定船期以 NB Workbench 为准，六项节点为开工、入坞、下水、试航、交船和合同交船；解绑后恢复本地手填日期。
- Activity Report 使用打开时的项目与船期快照，可手动刷新；已打开报告不会被外部改动自动刷新。
- 本地开发可在构建后运行 `node hub-server/scripts/nbw-local-check.mjs`，该脚本用独立临时数据在 Auth、NB Workbench 和 PAhub 之间做联调，不接触生产数据。
