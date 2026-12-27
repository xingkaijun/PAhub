# PAhub 使用手册

> 完整的中文操作手册（含 kjx 当前规则与 legacy 参考，带历史截图）已经放进平台：顶栏 Guide 默认显示，也可以直接打开 `/manual/`（源文件 `public/manual/index.html`，截图在 `public/manual/img/`）。本文件保留为部署和功能要点的简要说明。

## kjx 模式：当前用户操作（main 97bf04f）

GUIDE 的中文页是主要操作手册，English 提供对应快速说明。以下新规则只适用于 `AUTH_MODE=kjx`；本文件后面的 legacy 章节保留旧模式行为，不要把共享管理员密码、项目密码和恢复按钮的说明套用到 kjx。

### 登录、项目与四种角色

使用 kjx-auth 统一个人账号登录，不再输入 PAhub 的 ADMIN_PASSWORD，也不再需要项目密码。顶栏 Account 提供 Change password、My apps、Sign out；忘记密码联系账号管理员。退出会结束共享统一会话。

非 admin 只能看到本人是成员的项目。成员是该项目 **Default Leads + Default Assignees + Team Setup roster** 中账号 ID 的并集；创建者自动加入。手填 `manual-` 人员不等于 kjx 用户；仅在图纸上分配了负责人，不自动获得项目成员权限。admin 全项目可见；成员移除后项目列表和后续接口访问即时失效。

| 角色 | 常见操作 | 限制 |
| --- | --- | --- |
| admin | 全项目管理、成员授权、Config、图纸/PCF、Tracker 代勾、Local Backup、Fix Deadline、管理后台（/api/admin） | 删除/恢复等操作前仍须确认影响；当前无正式项目删除入口 |
| manager | 成员项目的 Config、Team Setup、Default Leads/Assignees、审图周期/节假日/报告等常规配置；图纸负责人/状态/备注、PCF 他人意见和指定提出人、船厂往来、Tracker 代勾；可创建项目 | 非成员项目拒绝；Local Backup、Fix Deadline、全局设置、管理后台、图纸作废/历史恢复等仍为 admin 专属 |
| reviewer | 成员项目 Inventory/报表只读；新增 PCF 意见/单条新轮、编辑本人轮次 Owner/行高，全部轮次本人时可改整条意见状态/页码/标签；本人 Tracker 勾选 | 无 Config；不能改他人 Owner、Reply、提出人或记录删除；不能代勾 |
| viewer | 成员项目只读、浏览 PCF 和可用报表 | 无 Config、PCF 写入或 Tracker 勾选 |

### Inventory、Assignees 与 Tracker

reviewer/viewer 主表保持常规小字号、列样式、状态徽标，未授权字段不能进入编辑态。Assignees 使用同样头像圆点，悬停查看姓名；有权限时点击下拉勾选，纯只读时无勾选入口。ID 优先解析、唯一旧姓名兼容；不能解析的 UUID 显示 **Unknown reviewer**，请管理人员重新分配，不自动猜测重名身份。

reviewer 只能勾/取消自己实际分配的账号 ID；其他栏置灰。项目成员 manager 与 admin 可代勾已分配人员，审计记录 Actor 和被操作人。旧姓名不是 kjx sub，须重新分配正确 ID 才可本人勾选。Ready 不是已发送；APR 是手动标记。Send All 每批最多 **100 张**（按勾选的 Ready 总数计算，包含无 PCF 和 APR 图纸，不自动拆分，超过 100 时前端禁用且服务端整批零写入）；提交时由服务端原子校验图纸版本、轮次、Reviewing 状态、非空责任人及全部完成/APR 状态，任一失效即返回 409 且不改任何数据。提交成功后自动打包；提交未确认时点 **Retry Send** 按原批次 ID 幂等重放，提交成功但打包失败时点 **Download Again** 重新下载该批次；点 **Discard Batch** 会先问服务端：批次其实已提交时改为下载归档，未提交时作废该批次 ID（之后迟到的同 ID 提交返回 409）；服务端无法确认时需再次确认才会只在本机丢弃。重试返回 403 时批次保留，不自动清除。旧版已生成的超 100 张归档仅保留只读重下载；旧版超 100 张且从未打包的批次，Download Again 会按每包 100 张拆成多个 ZIP 下载。进入新审图轮次时自动清空上一轮签核和 APR；过期页面的轮次签核写入（Tracker `PUT` 和随整项目保存 `PATCH` 一起发送的签核）会被 409 拒绝；批量撤销可恢复原签核，但新轮已有新签核时拒绝覆盖。单张导出默认不改状态；用导出菜单里的 Export and set Waiting Reply 才会把 Reviewing 的图纸转为 Waiting Reply（并清空审图人勾选，其它状态不动）。船厂回复导回仅 Waiting Reply → Reviewing。Tracker 右上角 Shipyard 可查看等待回复的图纸及已等天数，并重新下载以前的 Send All 压缩包。

### Team Setup 与 Config

人员从统一目录选择，选项包含开通 PAhub 的 admin/manager/reviewer，按专业映射筛选。目录不可用显示 **Directory unavailable, enter the name manually.**；手填只有姓名，不授予统一账号身份或成员资格。

Default Leads 每专业一个紧凑下拉，显示当前姓名，未选时为 Select … lead，列可滚动。Default Assignees 是 Team Setup 的按专业多选名单（目录选人 + 切换名单），**不是 Leads 单选框**。Apply & Reset All 会按默认人员重设图纸负责人，确认后再执行。

Remove member/删除 reviewer 要确认。服务端单事务清理本项目 drawing_assignees、Default Leads、Default Assignees 和 roster，写审计；其他项目关系及 **Tracker 历史保留**。该入口不允许删除自己以免误锁出项目；失败显示错误。

### 自动保存、权限拒绝与 Data Management

常规改动每 15 分钟自动保存一次（仅发送脏数据），状态栏显示下次自动保存时间；Save Now 立即保存，保存不遮挡编辑。隐藏页面/pagehide 尽力保存，关闭提醒与切换项目前先确认保存保留；网络失败按 3–60 秒退避独立重试，不改变 15 分钟节拍。回读失败标“待确认”，保留待同步；localStorage 满/禁用会明确告警，此时请保持页面打开并手动保存。kjx 托管 PCF 同样每 15 分钟保存，保留手动保存、离开提醒与 IndexedDB 本地持久化。等待回执或重新读取，不把输入完成当作落库。无权字段源头只读；服务端 403 会回滚项目乐观修改、清除待同步标记并提示无权限，不保留被拒改动。网络错误、409 冲突按各自提示处理。并发保存时，`disciplineDefaults` 与 `defaultAssignees` 在 409 或在途编辑回包时按专业仅重放本地真正改过的条目，不覆盖他人修改的其他专业；批量新增后保存期间继续编辑的图纸会在创建回执中补上服务端版本号和旧值基线（缺失基线时先回读比对），确保后续保存仍受冲突保护。

kjx Data Management 无 Save to Cloud、Cloud Fetch、Local Restore。仅 admin 可用：
- **Local Backup**：当前单项目离线 JSON（项目和 Tracker）。不等于全部 PCF/历史/交换文件的灾备。
- **Fix Deadline**：重算 Reviewing 期限并自动保存；提示正在保存后仍须检查成功，无需手动云保存。

全项目 JSON 可由 admin 在 **管理后台（实际入口 /api/admin，常称“/admin 后台”）导出或导入**，范围是后台支持的项目数据；不是完整 SQLite/PCF 数据目录快照。导入时非 PCF 图纸会按快照原样恢复状态、轮次、截止日及历史（不触发“收到新回复”推进轮次），任何与当前权威 PCF 托管字段不一致的条目或快照中缺失的现有 PCF 图纸都会在预检直接返回 409 且整批零写入。完整备份/恢复联系运维；不要使用 legacy Local Restore 操作线上项目。**当前没有正式的项目删除功能，请联系管理员。**

kjx Daily Log 只显示 Server，默认 Raw entries；Refresh 手动刷新，本项目 SSE 变更每秒最多触发一次刷新；Load more 按 500 条游标分页，无 2000 条截断，导出包含已加载记录。Merged consecutive 只合并同日、同一人、同一图纸的连续意见事件，其他人/图纸/状态事件会断开；未知操作人不合并。Server 显示实际落库记录；Actor 支持 All/按人筛选，Copy/CSV/PDF 含 Actor，旧记录/legacy/无用户系统记录显示 “—”。

## legacy 模式参考（下列旧操作章节）

以下管理员共享密码、项目密码、手动同步、Local Restore 与部署变量说明仅适用于 legacy；通用报表、PCF 和船厂流程可参考，权限仍以当前模式为准。

## 启动

需要 Node.js 24。首次运行 npm ci，然后 npm run hub:build；设置服务端环境变量后运行 npm run hub:start。默认地址 http://localhost:8080，局域网用户使用主机 IP。服务器不会自动读取 .env；Vite 的 VITE_ 值在构建时读取。

交互式 Legacy 部署设置 ADMIN_PASSWORD，API_TOKEN 留空；浏览器不再配置或使用机器令牌。ADMIN_PASSWORD 同时用于管理员登录、管理后台和需要管理员的 PCF 操作；未设置时所有人视为管理员（仅适合本地开发，启动日志会告警）；未设置 API_TOKEN 时不要求共享机器令牌，但受保护项目仍须解锁；公网暴露时可用 PAHUB_BASIC_AUTH 开启 Basic Auth（见 README）。共享 API token 不是个人账号，局域网 HTTP 不加密凭据。数据目录由 PAHUB_DATA_DIR 指定，默认 data；数据库默认为该目录的 papc.db。

## Comments：全项目意见汇总

选择项目后点击顶部 Comments，无需进入 Edit。统计卡片、专业/轮次/账龄图和意见清单只汇总已有 PCF 的图纸，正文仍以各 PCF JSON 为准，不另存入数据库。损坏文件会显示 drawing warnings，其他图纸仍可查看。

选择专业、图纸状态、意见状态、轮次、实际意见标签、未关闭天数，或输入全文关键词，然后点击 Apply filters；Reset 清除筛选。标签自动包含 Cost Affect 等新增值。全文搜索覆盖所有有效轮次；表格显示最新有效轮次及最近非空正文，Builder 回复摘要最多 200 字。点击列头排序，用 Rows per page 和翻页按钮查看更多意见。

点击整行、图号或意见编号，在新标签页打开 PCF 并高亮该意见。不存在的 ID 仍可正常打开 PCF；有鉴权的服务器仍使用原有 PCF token 登录流程。Export Excel 导出当前已应用筛选的全部结果及统计，不限当前页，也不包含托管凭据或图片内容。超长意见按 Record key / Part / Parts 续行保留完整文本。

收到项目变更通知只显示 Refresh 提示，不自动重载整张表。先 Refresh 再导出可确保看到最新意见。Comments 跟随操作系统深浅主题。

## 身份与权限

系统只有两种身份，不按人分账号：

- **审图人员**（未登录管理员）：打开站点即为审图人员；有项目密码的项目须先解锁。解锁后可浏览项目、图纸列表、Comments、Activity Report、Daily Log（均只读），可导出报表；在 PCF 页面内可正常审图、写/改/关闭意见并保存。不能做任何批量或项目级写操作。
- **管理员**（输入管理员密码）：在页面右上角或列表、Tracker 的 Admin Sign-in 输入服务端 `ADMIN_PASSWORD`。登录成功由服务端设置 12 小时会话（httpOnly、SameSite=Strict），页面据此解锁；再次点击可退出登录。会话以服务端为准，刷新页面后仍然有效，服务器重启后失效。会话 cookie 仅在请求为 HTTPS 时附加 Secure：直连 HTTPS，或经反向代理且 `X-Forwarded-Proto` 首项为 `https`（不依据 `NODE_ENV` 判断）。

| 操作 | 审图人员 | 管理员 |
| --- | --- | --- |
| 浏览项目/图纸/Comments/Activity/Daily Log、导出 | 允许 | 允许 |
| PCF 内写/改/关闭意见、编辑轮次与认可（保存 PCF 文档） | 允许 | 允许 |
| 改图纸状态/负责人/期限/版本、CommandBar 批量命令、删除图纸 | 禁止 | 允许 |
| Review Tracker 修改、Send All、同步/覆盖到服务器 | 禁止 | 允许 |
| Bulk Load、Team Setup、Import Builder Replies（列表菜单、拖放） | 禁止 | 允许 |
| PCF 内 JSON 替换导入、应用船厂回复、Send All 打包 | 禁止 | 允许 |
| Settings、/api/admin 与管理控制台 | 禁止 | 允许 |

未登录时上述管理员按钮置灰并提示 “Administrator permission required”。服务端同样强制：需要管理员的写接口在未授权时返回 403，不能靠前端绕过。未设置 `ADMIN_PASSWORD` 时所有人都是管理员（本地开发便利），启动日志会打印警告；对外部署务必设置。`API_TOKEN` 仍用于机器调用，视为管理员；`PAHUB_BASIC_AUTH` 行为不变（管的是能否进站）。

## 项目密码与大厅解锁

项目密码是项目访问权限，不等于管理员登录。管理员在 **Config → Project Password** 为当前项目设置、修改或清除密码；输入框为 password 类型，状态只显示 “Set” / “Not set”，不回显原文；按钮为 Set Password / Change Password / Clear Password，未修改输入时保持原密码。密码和哈希均不出现在 API 返回、项目 JSON 或后台导出中。

大厅中受保护项目可见小锁。点卡片后照常展开为全屏加载页（PG 标志、项目名），密码输入框直接出现在这张加载页上并自动聚焦，不再使用浏览器原生 prompt。按回车或 “Unlock” 提交；密码错误在原位提示，可重试。同一来源对同一项目在 10 分钟内失败 5 次后临时限速。点 “Cancel” 或按 Esc，加载页淡出回大厅，卡片恢复可用；正确后继续加载并淡出进入 Inventory。无密码项目流程不变。

密码正确后服务端签发项目专属的 HMAC 签名 cookie：HttpOnly、SameSite=Strict、有效期 12 小时；Secure 按实际 HTTPS 或 `X-Forwarded-Proto` 首项判断，与管理员会话一致。刷新、自动同步、drawings、PCF 页面/API、SSE、活动、日志、报表和导出都凭 cookie 访问，不再反复发送密码头。无有效 cookie 时项目接口返回 `401 PASSWORD_REQUIRED`，PCF 页面提示返回大厅。管理员会话与 `API_TOKEN` 视为已解锁全部项目；项目解锁不会获得管理员写权限。

修改或清除密码会更新密码版本，旧解锁 cookie 立即失效。刷新到受保护的上次项目或项目 URL 时，若没有有效 cookie，回到大厅并对该项目走同一加载页输入流程。

### 升级与明文密码迁移

部署前停止 Hub 并备份完整数据目录，确认服务端已设置 `ADMIN_PASSWORD`；未设置时沿用本地开发模式，所有人都是管理员，会跳过项目密码。拉代码后执行 `npm run hub:build`，然后重启（推送 main 不会自动部署）。启动时在监听之前用 SQLite `VACUUM INTO` 创建含已提交 WAL 内容的一致全库备份，文件为 `PAHUB_DATA_DIR/backups/before-project-password-<时间戳>-<随机编号>.db`；随后在事务中用 `node:crypto` 的 scrypt 和随机盐将旧明文迁入独立的 `project_passwords` 哈希表，并删除 `project_settings.password`。迁移幂等，无明文时不再备份或转换，无需手工重设原项目密码。数据库与备份目录须可写，备份或迁移失败将拒绝启动，不会继续明文服务。

迁移备份包含旧明文密码，应限制文件权限、离线保管，不要经网页下载或提交仓库；Windows 部署还应核对备份目录的 ACL。回滚时停止 Hub，先另存当前数据库，再将迁移前备份恢复到 `PAPC_DB_PATH`，移走当前库的 `-wal` / `-shm` 文件（并按完整备份恢复相关数据），然后启动匹配的旧版本；不要让旧版本直接读取迁移后的库。重启后需重新建立解锁会话。

## 编辑锁与保存

选择项目后默认以审图人员身份只读；点击 Admin Sign-in 登录管理员后解锁上述写操作，退出即恢复只读。列表的修改先进入浏览器脏数据，再由手动同步或自动同步保存；不要将“界面已更新”当作“服务器已保存”。切换项目前处理未保存提示。

## 图纸列表

维护图号、标题、专业、责任人、版本、轮次、期限与状态；支持过滤、排序和历史记录。PCF 会同步总意见数、未关闭意见数、轮次、版本及项目更新时间，不直接覆盖图纸工作流状态。管理员的脏数据每 15 分钟自动保存一次，状态栏显示下次保存时间，不再停输 3 秒即保存，也不再使用旧 Config 间隔；有未保存改动时右下角出现 Unsaved Changes 卡片，点 Save Now 立即保存（已没有单独的 Sync to Cloud 按钮）。

## Review Tracker 与 Send All

Reviewing 图纸按责任人的完成检查分成 Ready 与待审。Ready 图纸的 APR 仅由手动点击设置，只读取 tracker 中的 `__approved__` 记录，与 PCF 认可状态无关。进入新的审图轮次（单张、批量或 PCF 直接换轮）会在同一事务内清空上一轮的所有完成标记和 APR；过期页面携带旧轮次提交的签核会被 409 拒绝；批量撤销会恢复原签核，但新轮已有签核变更时拒绝覆盖。

Send All 单批上限为 **100 张**（按勾选的 Ready 图纸总数计算，包含无 PCF 和 APR 图纸；不自动拆分，也不自动截取前 100 张）。界面显示 `N / 100 selected` 并支持逐行勾选本批图纸；超过 100 张时按钮禁用，服务端同样整批零写入（旧页面发来的超 100 张同形 PATCH 也会被 400 整批拒绝）。点击 Send All 时先等待签核保存完成并保存待提交改动，读取一次 PCF `/index` 计算打包数量，同时复核候选集、版本、轮次、负责人、完成勾选和 APR 未变动，确认后调用 `POST /api/projects/:id/send-all`：服务端在同一事务内逐项校验并原子更新状态（APR 为真则 Approved，否则 Waiting Reply）及清空已有 tracker 记录（含 APR，不删除行），任一行失效即返回 409 `SEND_ALL_CONFLICT` 并整批不写。

状态提交后才请求船厂版 ZIP；打包包含每张有 PCF 图纸的船厂版 HTML 和带 BOM 的 manifest.csv，无 PCF 跳过且注明 no PCF。图号非法文件名字符换成 -，同名加 _2 等后缀。导出取调用时服务器最新版本。操作期间 **Send All** 按钮依次显示 `Saving...`、`Sending...`，打包下载阶段由 **Retry Send** / **Download Again** 按钮显示 `Packing...`。提交响应丢失或网络中断时，原批次保存在当前浏览器 localStorage（按项目和账号隔离），可点 **Retry Send** 用同一批次 ID 幂等重放，不重复推进状态；提交成功但打包失败时不回滚已发送状态，顶部提示“Statuses were sent, but the archive download failed …”，可点 **Download Again** 重新下载本次打包。旧版已生成的超 100 张归档仅保留只读重下载路径，不能用于新建超限批次。没有自动发邮件。

## PCF 在线编辑

点击图纸标题在新标签页打开 PCF。在线编辑意见、轮次和认可状态；修改通过细粒度保存提交，冲突时比较双方内容后选择。在线人数与软锁是提示，不替代权限控制。离线或失败时按 PCF 页面提示恢复待提交内容，确认服务器回执后再关闭。

## 导出与导入船厂回复

单张或 Send All 导出均生成可断网使用的船厂版 HTML。Owner、图纸属性和轮次锁定，只能填写当前轮次未关闭的意见及解锁的未答复历史意见。包括已认可图纸在内，船厂可以新增意见（每个文件最多 50 条），或在已有回复的 open 意见下加一轮跟进；新增内容只在船厂栏，导回时与回复一起合并，且不会让图纸轮次多跳一轮。

1. **打开**：把邮件里的 HTML 附件保存到本机，用浏览器打开。不需要联网或连接文件。
2. **写回复**：填入 Builder 回复，可添加图片。同一浏览器会在本机保存草稿；重新打开同一份附件可继续。若看到 “This browser cannot save drafts”，请经常生成回复文件。草稿不等于回件。
3. **生成并发送**：点击 **Create reply file**，把下载文件夹（或浏览器提示选择的位置）里的 `_reply-01.html` 等新文件发回，**不要发回原邮件附件**。有未生成的修改时，顶部会显示橙色提醒。Chrome / Edge 的保存菜单还提供 **Save into this file (Chrome/Edge)**，供需要把回复写入文件时使用。系统不自动发邮件。

PCF 页面还有两个整理工具：筛选栏的人员下拉（Owner 或 Builder 姓名）可只看某人的意见；Close shown 会关闭当前筛选结果里所有未关闭的意见（确认后执行，仅 manager 及以上）。

在 PCF 的 Exchanges 中上传回传 HTML，先 Preview，检查自动合并、冲突和忽略项，再确认导入。Owner 不导入；只读内容被改会显示完整性警告，需要管理员确认才能忽略其改动。服务器在预览后改变会要求重新预览。不要打开不可信来信执行脚本，应直接上传解析。HMAC 是篡改检测，不是加密或身份签名。

批量预览会标明浏览器短标识和回复序号。同一浏览器对同一导出以最新版本为准；不同浏览器的回件分别参与三方合并。已导入的相同回复不会重复应用；旧版 HTML 仍可上传。看到 **No replies found — this may be the original attachment** 时，请向船厂索取生成的回件。预览同时列出仍无回复的意见；应用后登记尚未填写的轮次回复日期。

如果图纸已认可（Approved，Approved with comments 除外），且回件包含有效的新意见或跟进轮次，批量列表会单独提示。**Apply all clean** 会跳过这些文件。点 **Review & reopen…** 查看详情并处理冲突，选择 **Confirm import and reopen** 后，图纸回到 Reviewing，PCF 回到 Under review，审查签署和 APR 清空。既有关闭意见保持关闭。仅有普通回复、重复回件或未接受任何新增项时，不会重新开启已认可图纸。

待回复图纸首次导回当前发件时，从 Waiting Reply 转为 Reviewing 并进入下一轮。每份实际合并了回复的文件在 Log 的 Server 视图记录一条 `BUILDER_REPLY`，重复导回或重试不重复记账。Copy、CSV 包含这些行，Export PDF 单列 “Builder Replies Imported”。

## 备份与恢复

建议在无人编辑时停止 Hub，备份整个数据目录：数据库、权威 PCF JSON、JSON 历史、导出基线、导入回执及 .pcf-export-key。仅复制数据库不能完整恢复 PCF 往来。恢复时停止 Hub，再替换已核实的完整数据目录。密钥需与基线一起恢复；备份目录应限制访问。旧系统一次性迁移见 docs/d1-migration.md。

管理后台（`/api/admin`）的 JSON 快照导入（`POST /admin/api/import`）不等同于完整数据目录恢复：非 PCF 图纸会按快照忠实恢复状态、轮次、截止日和历史（不触发“收到新回复”推进轮次，并按归一化快照逐项校验，不一致则回滚）；任何与当前权威 PCF 托管字段不一致的条目或快照中缺失的现有 PCF 图纸，预检都会直接返回 409 `IMPORT_CONFLICT` 并列出冲突项目/图纸/字段，整批零写入。导入前请先备份完整数据目录。

## 完整离线副本与外发版

PCF 的 Download HTML copy 与 Export JSON 用于自己的完整离线副本：保留流转记录、审批历史、已删除记录和其它业务字段，只移除协同时钟、回执、clientId、IP 等 Hub 内部字段。服务器记录导出及当时的基线；离线编辑后保留 documentId 和 export 元数据，经完整副本导入入口预览三方合并。服务器新增历史不会被离线旧版本清空，同字段双方都改动时必须明确选择。

发给第三方请用外发版；船厂往来使用 Exchanges / Send All 的锁 Owner 船厂版，仍只导入当前轮次未关闭意见的 Builder 回复。不要把外发白名单版本当作完整备份或整份替换原文档。

项目级离线文档备份：停服后执行 `npm run hub:export-pcf -- --project <项目ID> --data-dir <数据目录> --output <新ZIP路径> --hub-stopped`，生成全部已有 PCF 的完整 HTML ZIP 并保存导出基线。无 PCF 图纸列在 manifest 中，不会自动创建 PCF。此 ZIP 可作为离线副本导回；要回退整个部署版本仍须恢复完整 data 备份。

## 从旧 HTML 存储迁移

先停止 Hub，复制整个 data 到新的目录（含 DB/WAL、历史、往来基线和密钥）。先对副本执行 `npm run hub:migrate-pcf-json -- --data-dir <副本目录> --dry-run`，再加 `--hub-stopped` 实跑。查看文档/快照数及字节统计；检查页面、编辑、导出和船厂回复。原 HTML 目录保留为 `pcf-html-backup-*`，整体 data 备份位于数据目录同级。正式切换和回滚步骤见 [迁移说明](docs/PCF_JSON_MIGRATION.md)。站点认证开关仍默认关闭；不设置 API_TOKEN/Basic Auth 时无需站点共享凭据，但已设置项目密码的项目仍受项目解锁保护。

### P1 保存与 Daily Log 补充（legacy）

主应用同样固定 15 分钟自动保存，Save Now、关闭提醒、原有切换项目保存/放弃提示保留。失败重试独立于正常节拍。Daily Log 保留 Local/Server；Server 默认原始记录，提供 Refresh、本项目实时刷新、500 条游标 Load more，导出仅含已加载条目。独立/legacy PCF 的 autoSaveSeconds 默认 60 秒，可选择 Off/30/60/120/300 秒；只有 kjx 托管页覆盖为 15 分钟，不改导出文件/持久化设置。Tracker 每次勾选显示进行中，回读确认后才成功；失败保留意图并提供重试。
