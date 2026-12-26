# PAhub 修复交接（给 Antigravity）

2026-12-26 13:20 · 基于 `main` 的 `b4fccb3` · 工作区有未提交改动 · 前一审查文档：[CODE_REVIEW_2026-12-26.md](CODE_REVIEW_2026-12-26.md)

## 先读这些

- 本次目标：修复审查文档中的 R1–R8，Send All 每批新上限 **100 张**（含无 PCF 和 APR 图纸，不自动拆分）。
- 原始复现（只读参考）：`output/review-b4fccb3/repro.mjs`、`config-review.mjs`、`nbw-probe.mjs`、`evidence.md`。
- 本次验收脚本（部分按 dist 快照调整过路径）：`output/review-fixes/review-api.mjs`、`rounds-check.mjs`、`ui-check.mjs`、`nbw-check.mjs`、`config-review-check.mjs`。
- 运行日志在 `output/review-fixes/*.log`，包含修复前后的对照。
- 本地没有 npm 命令。定向单元测试用 `node hub-server/scripts/test.mjs 文件名`；需要 dist 时用 `node hub-server/scripts/build.mjs` 或参考 `output/review-fixes/build-ui.log`。

## 已完成并经我独立复测

| 编号 | 状态 | 关键实现 | 验证结果 |
| --- | --- | --- | --- |
| R1/R3 | 服务端与 UI 已改 | `POST /api/projects/:id/send-all`（`hub-server/src/send-all.ts`）、共享协议 `lib/send-all.ts`（上限100）、`lib/send-all-client.ts`、UI 重发与批次状态 | 100 张成功、101 张零写入；撤回/改派后旧提交 409；并发仅一批成功；重启后同 ID 重放幂等；丢失回执可复用；Legacy 超 100 的旧 PATCH 整批拒绝 |
| R2 | 已改 | `round-signoffs.ts`、状态流转清签核、批量撤销恢复快照、轮次绑定的 Tracker PUT、直接 PCF 换轮也清签核 | 三种入口新轮签核清空；撤销恢复原签核，新轮已签核则拒绝 |
| R4 | 已改 | `drawing-write.ts` 非PCF快照精确恢复，PCF 冲突预检，管理导入 409 | 原始复现 A 轮恢复一致；PCF 权威字段不被覆盖 |
| R5/R6 | 已改 | `project-config.ts` 按专业重放、`drawing-fields.ts` 创建后补基线、`projectSlice.ts` 409/回包合并 | 原 `config-review.mjs` 三模式已跑，回归见 `saveFix.log` |
| R7/R8 | 已改 | `nbw-ships.ts` 逐行跳过非法日期、持久化已确认删除（含旧库补列） | 非法月份不再 502；已删除船断网仍 not_found |

## 未完成，接手后按顺序做

1. **补测试收尾**
   - 新增/更新的正式测试：`send-all-commit.test.ts`（7 例）、`tracker-round.test.ts`（9 例）、`nbw-integration.test.ts`（R7/R8）、`send-all.test.ts`、`kjx-permissions.test.ts` 路由清单。
   - 待补：R4 的 `snapshot-restore.test.ts`（恢复者改过 `admin-api.ts` 的导入预检，但没有独立测试文件）；R5/R6 回归测试如仍在 `saveFix.log` 内请整理为正式文件。
2. **浏览器测试（已改 5 个：admin-dialog、kjx-membership、known-issues、kjx-acceptance-fixes、kjx-reviewer-view，日志 `browserA-*.log`）**
   - 仍待修 4 个：images、phase9、round5、pcf-offline-tabs（pcf-offline-tabs 首轮失败独立复跑两次通过，先确认是否时序）。
   - 真实小缺陷待修：受保护项目解锁前 presence 401（`App.tsx` 实时连接）；1280 紧凑导航溢出 4px；PAPC/PCF 页头 4px 差距（优先调主页面）。
3. **文档与 CI**
   - 更新 `MANUAL.md`、`public/manual/index.html`、`README*.md`、`CHANGELOG.md` 中 Send All 上限、发图/恢复/并发保存、船期行为。
   - `.github/workflows/browser-smoke.yml` 增加本次关键路径的冒烟脚本。
4. **统一验证（我未跑过全量）**
   - `node hub-server/scripts/test.mjs`（全部）→ `node hub-server/scripts/build.mjs` → Edge 全量 `node hub-server/scripts/e2e.mjs`。
   - R1–R8 用上面对应脚本复测；101 张必须零写入。

## 注意事项

- 未提交、未推送；`output/` 下为审查产物，不要提交。改动里已有 `hub-server/src/admin-api.ts` 导入预检（`writer.preflightImport`）和 `drawing-write.ts` 快照恢复，接手者改动前先读 diff。
- 类型检查尚未跑；先跑 `node hub-server/scripts/test.mjs send-all-commit tracker-round` 快速锁定回归，再跑全量。
- Legacy 旧页面只能发普通 PATCH，保留只读重下载旧归档路径；不要放宽 100 上限，也不要把 Tracker 旧版 PUT 拒掉。
- R2 的轮次绑定 PUT 只有新客户端会用；旧 PUT 语义保持不变。
- 验证脚本跑完后把结果补进本文件末尾，失败时写明场景、命令和日志名。

## 验证记录（接手者续写）

- 2026-12-26：R1/R3 独立脚本通过（Legacy/KJX、并发、幂等、100/101 边界）；R2 三入口通过；R4 原始复现通过；R7/R8 探针通过；R5/R6 原复现通过。
- 2026-12-26（Antigravity 收尾统一验证，Node v24.19.0 + Windows Edge 无头模式）：
  - **收尾修复**：修复 3 项真实 UI/实时问题（`App.tsx` 未解锁前不开启实时/presence 连接并在失权时停止轮询重连、`pg-design-system.css` 1280px 紧凑导航边缘 tooltip 防溢出 4px 及桌面页头对齐 79px、`inventory.css` `.paTableInput--num` 字号对齐 11px）与 PCF 关闭页面 presence 残留竞态（`pcf/template/PG-PCF-hub.html` `hubLeaving` + `document.hasFocus()` 保护）；更新 6 份浏览器冒烟脚本（`images`、`phase9`、`round5`、`pcf-offline-tabs`、`nav-compact`、`kjx-reviewer-view`）；同步更新 `MANUAL.md`、`public/manual/index.html`、`README.md`、`README.nbw.md`、`CHANGELOG.md` 及 `.github/workflows/browser-smoke.yml`。
  - **类型检查 + 全量单元测试**：`node hub-server/scripts/test.mjs` — **544 / 544 PASS**（0 fail，0 skipped，前后端 TypeScript 0 错误，90.7 s）。
  - **全量构建**：`node hub-server/scripts/build.mjs` — **PASS**（生成最新 `dist/` 与 `hub-server/dist/`）。
  - **Edge 全量 E2E 冒烟**：`$env:PAHUB_BROWSER_CHANNEL='msedge'; $env:PAHUB_E2E_SKIP_BUILD='1'; node hub-server/scripts/e2e.mjs` — **29 / 29 PASS**（0 fail；含 CI 工作流全部 10 个脚本、`lobby`、`nav-compact`、`phase8`、`images`、`phase9`、`round5`、`pcf-offline-tabs`、`kjx-reviewer-view`、`v26`、`manual`、`kjx-manual`）。
  - **R1–R8 实测验收（均针对最新构建 `dist/` 与 `hub-server/dist/app.mjs`）**：
    - `output/review-fixes/review-api.mjs`（`kjx`、`legacy`）：PASS。
    - `output/review-fixes/review-nbw.mjs`（R7/R8）：PASS（非法日期逐行跳过返回 200；已删除船断网保持 `not_found` 且不回显旧日期）。
    - `output/review-fixes/config-review-check.mjs`（`conflict`、`inflight`、`create`）：PASS（`otherChangePreserved=true`；新建编辑 409 冲突且 `final="theirs"`）。
    - `output/review-fixes/rounds-check.mjs`（`plain`、`pcf`、`direct`，以最新 `hub-server/dist/app.mjs` 运行）：PASS。
    - `output/review-fixes/review-ui.mjs`（`restore`、`round`、`retract`、`second-client`、`lost-ack`、`lost-pack`、`limit 100`、`limit 101`）：全部 PASS；最终构建复测确认 `limit 100`（`waiting=100, stillDone=0, batches=1, changes=100, failures=[]`）与 `limit 101`（`waiting=0, stillDone=101, batches=0, changes=0, requests=[], failures=[]`，101 张零写入）。
- 2026-12-26（代码交叉审查修复 H1 + M1–M13 后复验，Node v24.19.0 + Windows Edge 无头模式）：
  - **修复项**：H1（`projectSlice.ts` 防止 `pendingSaves` 含无版本基线时无限递归）、M1/M4（`ReviewTracker.tsx` `Retry Send` 直接重放冻结批次、权限门控、403/404 清理与 `Discard Batch`、提交后重置手选）、M2（`reviewTrackerSlice.ts` 过期轮次刷新同步 `rev`/非脏 `assignees`）、M3（`tracker-routes.ts` 鉴权先于轮次检查 + `coordinatedTransaction` 提交后推送）、M5（`pcf-exchange.ts` `SAVEPOINT` 内复查 `send_all` 回执防并发 TOCTOU）、M6/M7（`project-write.ts`/`drawing-write.ts` 预检并拒绝遗漏活跃 PCF 图纸与同轮/最小快照覆盖 PCF 工作流/Tracker）、M8（`projectSlice.ts` 恢复冲突构建 `remarkOps`）、M9/M10（`App.tsx` 后台/加载中 `EventSource` 断线 401/403 探针停重连 + 管理员登出重锁受保护项目）、M11/M12（CI 扩展至 14 脚本 / 51 触发路径、手册/变更日志/`admin.html` 文案对齐）、M13（`tracker-round.test.ts` 补齐 `finally` 还原 `loadDrawings`）。
  - **类型检查 + 全量单元测试**：`node hub-server/scripts/test.mjs` — **551 / 551 PASS**（0 fail，0 skipped，前后端 TypeScript 0 错误，93.6 s）。
  - **全量构建**：`node hub-server/scripts/build.mjs` — **PASS**（生成最新 `dist/` 与 `hub-server/dist/`）。
  - **Edge 全量 E2E 冒烟**：`$env:PAHUB_BROWSER_CHANNEL='msedge'; $env:PAHUB_E2E_SKIP_BUILD='1'; node hub-server/scripts/e2e.mjs` — **29 / 29 PASS**（0 fail，含 CI 全部 14 个冒烟脚本）。
  - **R1–R8 实测验收（最新构建）**：`review-api.mjs`（`kjx`/`legacy`）、`review-nbw.mjs`、`config-review-check.mjs`（`conflict`/`inflight`/`create`）、`rounds-check.mjs`（`plain`/`pcf`/`direct` 对接最新 `hub-server/dist/app.mjs`）及 `review-ui.mjs`（`restore`/`round`/`retract`/`second-client`/`lost-ack`/`lost-pack`/`limit 100`/`limit 101`）全部 **PASS**（`limit 100`：`waiting=100, stillDone=0, batches=1, changes=100`；`limit 101`：`waiting=0, stillDone=101, batches=0, changes=0, requests=[]`，101 张零写入）。
