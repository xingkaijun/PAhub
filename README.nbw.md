# PAhub 与 NB Workbench 数据共享

本仓库已接入 NB Workbench 的公司工作日历和船舶建造节点。日历与船期仍由 NB Workbench 统一维护，PAhub 只按授权读取。

## 环境变量

仅在 `AUTH_MODE=kjx` 时启用。不设置时保持原有功能。

| 变量 | 说明 |
|---|---|
| `NBW_SERVICE_URL` | NB Workbench 内网地址，只写 origin，如 `http://127.0.0.1:8791`。HTTP 仅允许本机地址 |
| `KJX_INTERNAL_URL` | KJX Auth 内网服务地址，默认 `http://127.0.0.1:8090` |
| `KJX_CLIENT_ID` / `KJX_CLIENT_SECRET` | PAhub 的服务客户端凭据，需要 `calendar:read` 和 `ship-schedules:read`，允许 audience `nbworkshop`。取 token 时显式请求 `scope=calendar:read ship-schedules:read` |

凭据只放在服务端环境，不进入前端、日志或项目备份。

## 行为

- 服务端启动时在后台读取公司日历（不阻塞启动），此后每 5 分钟同步一次，最新快照持久化在 SQLite。接口失败时沿用上次成功快照并标记 stale。
- 截止日计算：公司日历覆盖的年份（该年有任一假期或补班日）按公司日历；日历从未同步成功，或计算区间跨入日历没有数据的年份时，这些日子按周一至周五加**项目原有节假日**计算。保存响应与批量状态（bulk-status）响应都带 `calendarWarning`（`calendarUnavailable` / `missingYears`），页面顶部提示需要复核的截止日。
- NB Workbench 的名称里出现控制字符（Tab、换行等）时替换为空格；单行数据无效（例如非法月份 `2026-13-01`、非闰年 2 月 29 日、无效必填日期或控制字符 ID）时只跳过该行并记录行号，不会让整份日历或整个搜索返回 502。整包结构异常仍会拒绝，且全部为无效行的响应不会推断船舶已删除。
- NB Workbench 返回 401/403 时写日志并丢弃缓存 token（401 立即重取一次），密钥轮换或新授予 scope 后无需等 token 过期。
- 公司日历只影响后续进入 Reviewing 的图纸，不自动改写已有截止日。手动 Fix Deadline 使用同一日历。
- Config 页面可查看日历年份、假期区间和补班日，并可手动刷新；KJX 模式下项目节假日只读。
- Project Summary 可逐船绑定 NB Workbench 船舶。绑定保存稳定船舶 ID，已绑定船期以 NB Workbench 为准，六项节点为开工、入坞、下水、试航、交船和合同交船；解绑后恢复本地手填日期。
- 搜索结果 10 分钟内可直接绑定；超过 10 分钟或 hub 重启后，保存时服务端按船号重新搜索确认。确认不了（NB Workbench 不可用、船已删除、船号不唯一）时该行保持未绑定、保留本地日期，同一次保存里的图纸等其他改动照常保存，响应带 `shipLinkWarnings` 并在页面顶部提示。
- 船期刷新按项目缓存 30 秒；一次刷新中第一次上游失败（超时、网络、token）后，其余船直接返回缓存快照，不再请求。
- NB Workbench 对某船返回空结果时视为该船已删除（`status: not_found`），并持久化到 `nbw_ship_snapshots.missing`（旧库启动时自动补列）。此后即使遇到网络中断或重启，仍保持 `not_found` 并继续隐藏旧日期，直到上游再次返回同 ID 的有效船期或人工解绑为止；解绑后仍会恢复本地手填日期。
- Activity Report 使用打开时的项目与船期快照，可手动刷新；已打开报告不会被外部改动自动刷新。
- 本地开发可在构建后运行 `node hub-server/scripts/nbw-local-check.mjs`，该脚本用独立临时数据在 Auth、NB Workbench 和 PAhub 之间做联调，不接触生产数据。
