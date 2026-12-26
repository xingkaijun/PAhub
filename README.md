# PAhub

单 Node.js 24 进程、同源 HTTP 服务：PAPC 图纸工作流、Review Tracker、PCF 在线协作编辑及船厂回复三方合并。SQLite 使用 Node 内置 node:sqlite，PCF 权威正文及历史快照保存在 JSON 文件中；页面套用内存中的单文件 HTML 模板，外发与离线副本仍是 HTML。

## 快速开始

~~~powershell
npm ci
npm run hub:build
$env:PAHUB_DATA_DIR = '<数据目录>'
# 可选：$env:ADMIN_PASSWORD、$env:API_TOKEN、$env:PAHUB_BASIC_AUTH（见下文）
npm run hub:start
~~~

默认 http://localhost:8080。服务端读取进程环境，不自动加载 .env。浏览器使用个人 KJX 身份，或使用受保护的 Legacy 入口并通过管理员会话登录。不要给浏览器配置机器凭据。Legacy 的 API_TOKEN 仅用于机器专用部署；交互式 Legacy 部署应留空。未设置 ADMIN_PASSWORD 时 Legacy 视所有访客为管理员，只适合隔离的本地开发。

旧部署迁移：删除构建环境中的 VITE_DATA_API_TOKEN，轮换任何曾打包到网页的令牌，清理旧网页缓存与产物，重新构建并部署。旧后台登录端点已停用；后台复用主界面的限时管理员会话，注销后立即失效。对外部署优先启用 KJX；如仍用 Legacy，应启用 ADMIN_PASSWORD、HTTPS 和受保护的反代入口。

## 经 frp 暴露到公网

匿名部署默认不做认证。公网暴露时用下面任意一种方式加一层 Basic Auth；两种方式互斥，只需要选一种。

- **frp http 类型代理**：直接在 frpc 配置里加凭据，不改 PAhub：

  ~~~toml
  [[proxies]]
  name = "pahub"
  type = "http"
  localPort = 8080
  customDomains = ["pahub.example.com"]
  httpUser = "pahub"
  httpPassword = "<强密码>"
  ~~~

  旧版 ini 配置中这两个字段名为 `http_user` / `http_pwd`。
- **frp tcp 类型代理**：frp 没有这个选项，改为设置服务端环境变量 `PAHUB_BASIC_AUTH=<用户名>:<密码>`（例如 `pahub:<强密码>`）。设置后，静态资源、API 和 SSE 所有请求都要先通过 Basic Auth，未通过返回 401 和 `WWW-Authenticate`；留空或未设置时完全不启用，行为与原来一致。

使用 Basic Auth 的交互式部署请将 `API_TOKEN` 留空；浏览器构建不接受机器令牌。Basic Auth 的密码是明文传输，公网使用时应再在 frps 前面加一层 HTTPS（Caddy 或 nginx）。

## 主要功能

图纸列表与 PCF 认可状态同步；APR 手动覆盖与旧记录兼容；Send All 单批上限 **100 张**（含无 PCF 和 APR 图纸，不自动拆分，超限零写入），通过专用 `POST /api/projects/:id/send-all` 事务校验完成状态、APR、负责人、轮次与版本后原子提交，支持同批次 ID 幂等重试及旧归档只读重下载；进入新审图轮次自动清空上一轮签核与 APR（批量撤销可在新轮无签核时恢复，过期轮次 Tracker 写入返回 409）；后台 JSON 快照导入忠实恢复非 PCF 工作流字段与历史，并在预检发现过期 PCF 权威字段冲突时返回 409 拒绝整批写入；多人保存支持按专业重放配置改动与新图纸创建后的版本基线保护；PCF 细粒度编辑、SSE、冲突与离线恢复；单张导出、Owner 锁定、HMAC、船厂 HTML 预览及三方合并；快照与审计。

可选的公司工作日历与 NB Workbench 船舶建造节点共享见 [README.nbw.md](README.nbw.md)。

## 开发与验证

npm run hub:dev 启动同源开发模式；npm run hub:build 构建前端与服务端；npm run hub:test 执行原生 SQLite、路由、集成、PCF、实时、船厂往来和 Send All 测试。测试使用临时端口和临时数据目录。

全部业务 API 已按模块并入 hub-server；读接口直接查询规范化表，不再依赖 Worker、D1Adapter 或 SQL 兼容视图。生产数据与日志不应提交。完整备份应含数据目录及 PCF 导出签名密钥。

中文操作手册：平台顶栏 Guide 或 `/manual/`（源文件 [public/manual/index.html](public/manual/index.html)）；简要说明：[MANUAL.md](MANUAL.md)。更新记录：[CHANGELOG.md](CHANGELOG.md)。运行配置：[hub-server/README.md](hub-server/README.md)。旧数据一次性迁移：[docs/d1-migration.md](docs/d1-migration.md)。

## PCF JSON 存储、迁移与备份

- 权威文件：`data/pcf/<项目ID>/<图纸ID>.json`，历史：`.history/<图纸ID>/*.json`。SQLite 只存指针和摘要。
- Hub 启动在监听前检测旧 HTML/混合存储，先备份 PCF 和 DB/WAL/SHM 到数据目录下 `backups/before-pcf-json-<时间>-<uuid>/`，再自动转换并保留 `pcf-html-backup-*`；失败记录原因并回退旧 HTML 读写，修正原因后重启重试。部署需重新 `npm run hub:build` 再重启，无需手动停服跑迁移。也可用 `npm run hub:migrate-pcf-json -- --data-dir <副本目录> --dry-run` 校验；确认副本无服务使用后以 `--hub-stopped` 离线实跑。原始往来 HTML 不转换。详见 [迁移与回滚](docs/PCF_JSON_MIGRATION.md)。
- PCF 图片改为按内容哈希单独存储（JSON 和历史只存引用）。上线时停服、备份 data 后执行 `npm run hub:migrate-pcf-images -- --data-dir <数据目录> --dry-run`，再加 `--hub-stopped` 实跑；可重跑。详见 [PCF 图片存储与历史保留](docs/PCF_IMAGE_STORAGE.md)。
- 完整副本保留业务历史，外发版继续按白名单裁剪；Send All 仍是船厂版 ZIP。完整副本导回使用导出基线三方合并。
- `npm run hub:export-pcf -- --project <项目ID> --data-dir <数据目录> --output <新ZIP路径> --hub-stopped` 导出项目完整 HTML 副本（记录基线）。ZIP 不包含数据库、全部审计或密钥，不能替代停服后备份整个 `data/`。
- 生产模板更新后重启即可，不需要 `hub:upgrade-pcf` 批量改写 JSON；该旧命令仅供未迁移 HTML 的维护。
