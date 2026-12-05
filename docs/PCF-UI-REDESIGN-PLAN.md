# PCF 页面 nbins-ui 改版计划（仅计划，未改源码）

对象：`D:\Code\PAhub\pcf\template\PG-PCF-hub.html`（615,902 字节，单文件离线 HTML）。
目标：视觉对齐 PAhub 其它页面（`components/nbins/pg-design-system.css`、`pahub-nbins.css`），**不改数据、不改 id、不改打印/Excel 输出**。
原则：只“加样式层 + 加类名”，不删不改现有 id/class；所有新样式包在 `@media screen` 里，打印（13 个 `@media print` 块）保持原样。

## 1. 现状清单（不能破坏的部分）

### 1.1 文件结构（字节偏移，供定位）
| 区块 | 位置 | 说明 |
|---|---|---|
| `<style>` 主样式 | 261 起 | 含 4 个 `@font-face "PCF Serif"`（Source Serif 4 静态 400/700/斜体，base64 合计 131,556 字符）；`:root` 变量；163 条 `:root[data-theme="dark"]` 规则 |
| `<style id="pahub-banner-v6">` | 206,428 | 头部栅格、原生 dialog 锁滚动、`header.banner` 青色渐变 `#399b94→#278c84` |
| `<style id="pcf-cost-affect-tag">` | 210,822 | Cost Affect 标签色 |
| `header.banner.glass` | 211,397 | 内含 PNG logo base64（103,802 字符） |
| `section#overview` / `section#sticky-tools` / `div#workspace` / `#bottom-status` / `dialog#modal` / `dialog#image-dialog` / `div#toast` | 318,105 起 | 见 1.2 |
| `script#pcf-schema`、`script#pcf-data`（JSON） | 328,661 / 329,946 | `splitDataBlock` 要求**恰好一个** `#pcf-data` |
| 3 段应用 JS | 330,697 起 | `toast()`、`openModal()`、`snapshotHTML()`、`--sticky` 的 ResizeObserver 等 |

### 1.2 JS / 适配器 / 测试依赖的 id 与 class（全部保留）
- 头部：`header.banner`、`.brand`、`.logo`、`.brand h1`、`.banner-actions`、`.banner-nav`、`.banner-menu`、`.banner-menu-panel`、`.menu-trigger`、`.menu-open`、`.connection-status`、`#save-state`、`.save-line(.dirty)`、`#save-btn`、`#save-menu-btn`、`#save-as-btn`、`#connect-file-btn`、`#file-connect-btn`、`#json-menu-btn`、`#export-json-btn`、`#import-json-btn`、`#excel-menu-btn`、`#export-btn`、`#print-xlsx-btn`、`#more-btn`、`#help-btn`、`#theme-btn`。
- 托管注入（`pcf-banner-toolbar.ts`）：给 header 加 `.pahub-unified`，插入 `.pahub-toolbar`/`.capsule`/`.pahub-io`/`#pahub-export`/`#pahub-import`/`#pahub-exchange`/`#pahub-name`/`#pahub-hosted-actions`，并在运行时追加 `<style id="pahub-banner-toolbar-style">`（排在模板样式之后，优先级更高）。
- 控制面板：`#overview`、`#panel-lock`、`#lock-hint`、`[data-project]` 各输入框、`#approval-code`、`#approval-select`、`#comment-donut`、`#donut-open`、`#donut-closed`、`#total-count`、`#open-count`、`#closed-count`、`#round-badge`、`#current-round`、`#history-btn`、`#circulate-btn`、`#pcf-history-rows`、`.pcf-date`。
- 工具条：`#sticky-tools`（高度写入 `--sticky`）、`.tab[data-filter]`、`#all-tab-count` 等、`#search`、`#tag-filter`、`#person-filter`、`#bulk-close-btn`、`#bulk-round-btn`、`#add-btn`、`#formatbar`、`#index-btn`、`#font-family`、`[data-format]`、`.palette-anchor`/`.palette-menu`/`#text-palette`/`#fill-palette`、`#font-down`/`#font-up`/`#font-size-label`。
- 评论区：`#workspace.workspace`（JS 切 `.with-index`）、`.index-panel`、`#index-list [data-action="jump"][data-cid]`、`#comments article.comment[data-cid]`、`.comment.closed`、`.comment-head`、`.comment-number`、`.page-field`、`.person-input`、`.header-round-select`、`.tag-toggle(.active)`、`.status-drag/.status-knob`、`#round-<id>`、`.round-grid`、`.round-side[data-side]`、`.editor[data-side]`、`.resize-handle`、`[data-action="attach"|"delete-image"]`、`.attach-button`、`[data-cfield]`、`[data-name-field]`、`.hub-*`（冲突/合并 UI）、`#clear-filters`、`#page-size`、`#prev-page`、`#next-page`。
- 其它：`#fab-save`、`#fab-add`、`#bottom-status`、`#autosave-feedback`、`#app-version`、`#modal`、`#modal-title`、`#modal-body`、`#modal-footer`、`[data-action=close-modal|modal-submit]`、`#image-dialog`、`#large-image`、`#json-input`、`#image-input`、`#toast`（测试读 `textContent`）。
- `pcf-save-status.ts` 往 `#bottom-status` 插 `aside#pahub-save-status`；`pcf-comment-focus.ts` 依赖 `#clear-filters`、`#index-btn`、`#workspace`；`pcf-kjx-adapter.ts` 依赖 `#pahub-auth-notice`、`.page-field,.tag-toggle,.status-drag,.resize-handle,.pcf-date` 等。
- 测试切片：`banner-toolbar.test.ts` 用字符串 `const bannerMenus=` 到 `// Connection never writes.` 截取 JS，这两个标记**不能改**。
- 测试硬性数值：`phase8-browser-smoke.mjs` 要求 logo 高 `32px`、PCF 头与 PAPC 头高度差 ≤2px、工具按钮单行不溢出；`cost-affect.acceptance.js` 要求 Cost Affect 背景 `rgb(255,237,213)` / 暗色 `rgb(100,52,15)`；`banner-menu-colors.acceptance.js` 要求菜单项对比度 ≥4.5；`kjx-reviewer-view-browser-smoke.mjs` 要求只读/编辑列字号一致。

## 2. 变量映射（旧 → `--nb-*`）

做法：在 `pcf-cost-affect-tag` 之后新增 `<style id="pcf-nbins">`，先声明 `--nb-*`（从 `pg-design-system.css` 的 `:root` 复制约 60 个变量，约 3KB），再在 `@media screen { :root:not([data-theme="dark"]) { ... } }` 里把旧变量指向新变量。打印仍用旧值。

| 旧变量 | 旧值 | 新值 | 备注 |
|---|---|---|---|
| `--paper` | `#f7f5f0` | `var(--nb-bg)` `#f3f6f5` | body 背景，去掉两个暖色径向渐变 |
| `--surface` | `#fffefa` | `var(--nb-card)` `#fff` | 卡片/输入框 |
| `--ink` | `#33342f` | `var(--nb-ink-1)` `#15201e` | |
| `--muted` | `#77776d` | `var(--nb-text-muted)` `#586665` | |
| `--line` | `#dddcd1` | `var(--nb-line)` `#e2e8f0` | |
| `--accent` | `#b76448`（赭红） | `var(--nb-accent)` `#0f766e` | 主按钮、焦点框、`.fab-add` |
| `--accent-soft` | `#f3e7df` | `var(--nb-accent-soft)` | |
| `--green` / `--green-soft` | `#426b55` / `#e8efe8` | `--nb-st-success` / `--nb-st-success-bg` | 已关闭 |
| 新增 `--pcf-open` / `--pcf-open-bg` | 原借用 `--accent` | `--nb-st-warn` `#ad6f14` / `--nb-st-warn-bg` | “Open” 语义与主色拆开 |
| `--font`（界面） | Aptos… | `var(--nb-sans)` | 只用于界面；`.editor` 正文默认字体不变（见 3） |
| `--title-font` | Cambria… | `var(--nb-serif)` | |
| 硬编码 `#f1f0e9`（`.comment-head`） | | `var(--nb-surface)` | |
| 硬编码 `#384437`（`.toast`） | | 白底卡片 + 左边框色（见 4.6） | |
| 甜甜圈 `#e2e4d9/#6d8969/#b76448` | SVG 属性 | CSS `stroke:` 覆盖为 `--nb-line/--nb-st-success/--pcf-open` | 不改 SVG 属性，用 CSS 覆盖 |
| 暗色 `--accent` | `#e3a082` | 青色系，例如 `#4fb3a9`（需实测对比度） | 暗色其余 162 条规则先保留 |

不动：`.round-side` 的用户填充色（`validFill`）、文字调色板、Cost Affect 标签色、所有 `@media print`。

## 3. 字体策略与体积

现状：4 个 Source Serif 4 静态字（`PCF Serif`），用户可在单元格选它，评论内容里会保存该字体名，**名字必须保留**。

| 方案 | 内容 | 增量（base64 后） |
|---|---|---|
| A 全量 latin 可变字 | Inter 48,256 B、JetBrains Mono 40,404 B、Source Serif 4 可变正/斜 102,512 B，替换现有衬线 | 约 +123KB（文件约 740KB） |
| **B 推荐** | 衬线：`--nb-serif` 首选 `'PCF Serif'`，复用现有 4 个字面，0 增量；Inter：latin 可变子集（ASCII+Latin-1+常用标点，保留 wght 轴）；JetBrains Mono：仅 ASCII 子集 | 估计 +55~75KB（Inter 约 30~40KB、Mono 约 12~18KB，原始字节×1.34），以实测为准 |
| C 仅回退 | 不嵌入，靠 `Segoe UI`/`Consolas` | 0，离线外观和其它页面差别明显 |

B 的实现：`pip install fonttools brotli`，对 `node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2` 与 `jetbrains-mono-latin-wght-normal.woff2` 运行 `pyftsubset --unicodes=U+0020-007E,U+00A0-00FF,U+2013-2026,U+2190-2193,U+2212 --flavor=woff2 --layout-features='kern,liga,tnum,lnum'`。把子集脚本放进 `hub-server/scripts/`（例如 `subset-pcf-fonts.mjs` 调用 pyftsubset），产物 base64 写入 `@font-face{font-family:"Inter Variable";font-weight:100 900;font-display:swap}`。
中文继续回退到 `Microsoft YaHei`/`PingFang SC`（`--nb-sans` 已包含）。`.editor` 正文默认仍走 `font-family` 选择器里的“Default”（Aptos 栈），避免改变用户文档外观和 `kjx-reviewer-view` 字号断言。

## 4. 分区改动

### 4.1 头部（frosted teal）
- 已是青色渐变；改为 `background:rgba(15,118,110,.85);backdrop-filter:blur(16px)`、`border-radius:12px`、外留 `margin:12px 12px 0`。暗色用 `rgba(11,94,87,.88)`。
- 品牌：`h1` 改 `var(--nb-sans)` 900 大写，`span` 用 `#9cf2e8`；副标题加 `.eyebrow`（mono 9px，0.18em 字距）。logo 外包白色圆角框，**图片高度保持 32px**，头部总高度保持 79px（phase8 断言）。
- 未托管时 `.banner-nav` 按钮套用 `.capsule` 同款半透明胶囊（与 `pcf-banner-toolbar.ts` 视觉一致），托管时由运行时样式覆盖，不冲突。

### 4.2 工作区 28px 网格
- `main`（或 `#workspace`）屏幕下加 `--nb-canvas` + 28px `--nb-grid` 双向线、`border-radius:12px`、`border:1px solid var(--nb-line-1)`。
- `#overview`、`#sticky-tools` 改白卡：`--nb-r-card`、`--nb-sh-1`；`.section-label`/`.control-heading>span` 改 `.nbLabel` 风格（mono 大写）。`#sticky-tools` 保持 `position:sticky`，不加会改变高度的 padding（`--sticky` 由 JS 计算，自动适配）。
- `.tab.active` 改青色胶囊（`--nb-accent-soft` 底 + `--nb-accent` 字）。

### 4.3 评论卡片
- `.comment`：白底、`border:1px solid var(--nb-line-1)`、圆角 14px、`--nb-sh-1`；悬停只加深阴影，**不做 translateY**（6000 条评论性能 + contenteditable 光标抖动）。不在卡片上用 `backdrop-filter`。
- `.comment-number`：mono 字体、`tabular-nums`；`.comment-head` 底色 `--nb-surface`，左侧悬停条用 `--nb-accent`（替换 `#3f9a82`）。
- `.comment.closed`：`--nb-st-neutral` 系；`.status-drag` open/closed 用 `--pcf-open` / `--nb-st-success`。
- `.round-side` 与 `.editor` 只改边框/分隔线颜色，不改字体与填充。

### 4.4 暖纸抽屉
PCF 没有抽屉组件，不新增。暖纸用在两处“细看”界面：
- `.workspace.with-index .index-panel`：`--nb-paper` 底 + 96px/24px 双网格（复制 `.nbDrawerBody` 背景），`--nb-paper-line` 分隔，当前项左边 3px 青色条。
- `dialog#modal .dialog-body`（历史、文件选项、冲突合并 `.hub-conflict`）：同样暖纸；`.dialog-head` 用 `--nb-paper-card`；`.hub-conflict` 卡片用 `.nbNoteCard` 风格。

### 4.5 对话框（`<dialog>` 替代 confirm/prompt）
当前原生调用（JS 段内）：
1. 放弃草稿 `confirm('Discard the draft and all unsent edits?…')`
2. `confirm('Export to Builder and set this drawing to Waiting Reply?…')`
3. `confirm('Void this export? Further imports will be rejected.')`
4. `confirm('Close '+n+' open comment(s) currently shown by the filters?')`
5. `prompt('Optional nickname …')`
- 新增 `<dialog id="confirm-dialog" class="nbNativeDialog">`（标题、正文、取消/确认两按钮，`data-action="confirm-ok|confirm-cancel"`），和 `function askConfirm(message,{ok='OK',danger=false}={})` 返回 `Promise<boolean>`；Esc/背景点击 = 取消；焦点默认落在取消（危险操作）。
- `showModal` 不存在时（老浏览器/jsdom）回退 `window.confirm`，保证离线文件在任何浏览器都可用。
- 昵称改用现有 `openModal()` + 一个输入框表单。
- `snapshotHTML()` 克隆前确保 `#confirm-dialog` 已关闭并去掉 `open` 属性。
- 样式：`#modal`、`#image-dialog`、`#confirm-dialog` 统一 `.nbModal` 外观（圆角 12px、`--nb-shadow-pop`、`::backdrop` 用 `--nb-modal-scrim` + 2px 模糊），保留 `pahub-banner-v6` 里的滚动锁。

### 4.6 Toast（替代 alert）
模板 JS 段里没有 `alert(`；已有 `toast(text)` 与 `#toast`。改为：`toast(text, tone='info')`（向后兼容），给 `#toast` 加 `toast--info|success|error` 类；外观照 `.toast`（白底、4px 左边框、`--nb-shadow-pop`）；位置保持底部居中、在 `#bottom-status`（32px）之上，避开右下 `#fab-add`。`role="status"`、`hidden` 切换、`textContent` 都不变（`pcf-complete-ui`、`pcf-triage`、`v26` 测试读它）。适配器的 `#pahub-auth-notice` 保持 `role=alert`，只换配色。

### 4.7 KPI 计数
- `#total-count`、`#open-count`、`#closed-count`：`--nb-serif` 420–480 字重、`tabular-nums lining-nums`；上方标签 mono 9.5px、0.16em 字距。`#round-badge`、tab 内计数改 mono 计数胶囊。
- 原生 `countUp(el,to)`（约 20 行，照 `count-value.ts` 逻辑）：`prefers-reduced-motion`、`document.hidden`、`navigator.webdriver` 为真或无 `requestAnimationFrame` 时直接写最终值；否则 ≤600ms 缓动，只在数值变化时触发。最终值必须由原有渲染代码同步写入后再动画（动画从旧值走到新值，结束时与原值一致），测试读到的始终是正确数字。
- 甜甜圈描边加 `transition: stroke-dasharray .4s var(--nb-ease)`，减少动效时关闭。

### 4.8 底栏与浮动按钮
`#bottom-status` 改 `.bottomStatusBar` 风格（白 90% + blur，mono 版本号）；`#fab-add` 用 `--nb-accent`、阴影改青色；`#fab-save` 同色系描边。

## 5. TEMPLATE_VERSION 是否要升

- 托管页面每次都用当前模板 `renderTemplate(data)` 渲染（`pcf-api.ts:124-133`），**不升版本也会立刻看到新样式**。
- 版本号只影响 `upgradeFile()`：`from >= TEMPLATE_VERSION` 时跳过。磁盘上存的/离线 HTML 要换新样式和新对话框，必须升到 **8** 并跑 `npm run hub:upgrade-pcf`（会写 `.bak-*` 备份，且校验数据不变）。
- 已发给船厂的导出文件：保留旧外观，照常可用；回传导入只用 `parseHTML` 读 `#pcf-data`，与 CSS/版本无关（由 `exchange*.test.ts` 覆盖）。离线文件由 `snapshotHTML()` 克隆当前 DOM 生成，所以新导出会带新样式；需确认运行时注入的 `#pahub-banner-toolbar-style` 是否被带进离线文件（见风险 6）。
- 升版本时需同步修改的测试（硬编码 `7`）：`banner-toolbar.test.ts:97`、`builder-drafts-browser-smoke.mjs:54`、`exchange-edge.test.ts:44`、`exchange.test.ts:121,125`、`kjx-features.test.ts:174,188`（含 `TEMPLATE_VERSION===7`）、`phase8.test.ts:135,144,148`、`v26.test.ts:99`。
- 建议：样式步骤（6.1–6.7）不升版本；6.8 换掉 confirm 后（改变了离线文件的行为）一次性升到 8。

## 6. 执行步骤（每步一个小提交）

每步通用验证：`npm run hub:test -- <文件名>`（会先跑 `typecheck`）；截图用 Playwright 打开模板（离线 `file://`）和托管页 `/pcf/<project>/<drawing>`，1440×900 与 900×900，亮/暗两套，存 `output/pcf-redesign/<step>-*.png`；记录 HTML 字节数。内存紧张时只跑列出的单测，不跑全量 e2e。

0. **基线**：截图 + 字节数；跑 `banner-toolbar.test.ts pcf.test.ts pcf-complete-ui.test.ts pcf-triage.test.ts v26.test.ts realtime.test.ts`，记录全部通过。
1. **变量层**：新增 `<style id="pcf-nbins">`，只放 `--nb-*` 和第 2 节映射（screen + 非暗色）。验证：上述单测；`cost-affect.acceptance.js`、`banner-menu-colors.acceptance.js`；打印预览（`page.pdf`）与基线逐页比对无差异。
2. **字体**：加子集脚本，嵌入 Inter/Mono 子集，`--nb-serif` 指向 `PCF Serif`。验证：字节增量 ≤80KB；`document.fonts.check('12px "Inter Variable"')` 为真；`kjx-reviewer-view-browser-smoke.mjs`。
3. **头部**：4.1。验证：`phase8-browser-smoke.mjs`（32px logo、高度差 ≤2px、单行）、`nav-compact-browser-smoke.mjs`、`banner-toolbar.test.ts`；900px 截图无溢出。
4. **工作区 + 控制面板 + 工具条**：4.2。验证：`pcf.test.ts`、`builder-drafts-browser-smoke.mjs`；滚动时 `#sticky-tools` 不遮挡（`--sticky` 正确）。
5. **评论卡片 + 底栏 + FAB**：4.3、4.8。验证：`comments-6000.acceptance.js`（滚动性能不退化）、`images-browser-smoke.mjs`、`kjx-features-browser-smoke.mjs`。
6. **暖纸索引栏 + 对话框外观**：4.4 及 4.5 的纯样式部分。验证：`admin-dialog-browser-smoke.mjs`、`import-dialog.acceptance.js`、`v26-browser-smoke.mjs`（`#modal-footer [data-action=modal-submit]`）。
7. **Toast + KPI 计数**：4.6、4.7。验证：`pcf-complete-ui.test.ts`、`pcf-triage.test.ts`、`v26.test.ts`（读 `#toast`）；减少动效模式下截图。
8. **confirm/prompt → `<dialog>` + 升版本到 8**：4.5 逻辑部分 + 第 5 节。需同步改测试：`pcf-triage.test.ts:47-84`（改为点击 `#confirm-dialog [data-action=confirm-ok]` 并等待），`builder-drafts-browser-smoke.mjs:104`、`known-issues-browser-smoke.mjs:116`、`kjx-features-browser-smoke.mjs:41` 中依赖原生对话框的地方，以及第 5 节所列版本号。新增一条 `lobby` 式断言：PCF 页面不再弹原生对话框。验证：`npm run hub:test`（全量单测）、`npm run hub:e2e`（内存允许时）；`hub:upgrade-pcf --dry-run` 对 `data/` 副本报告 `would-upgrade` 且数据不变。
9. **收尾**：更新 `docs/PAHUB_DESIGN.md` 中 PCF 部分；对比基线截图给评审。

## 7. 风险

1. **打印/Excel 回归**：新样式漏出 `@media screen` 会改打印。对策：所有规则包在 screen 内，每步做 PDF 比对。
2. **暗色主题**：163 条暗色规则大量硬编码暖色，映射只覆盖亮色。暗色先只换主色和头部，菜单对比度靠 `banner-menu-colors` 把关；完整暗色 nb 化另开任务。
3. **“Open” 颜色语义**：原来 open 与主按钮同为赭红，换成青色后 open 必须改用 warn 色，否则“未关闭”不再醒目。
4. **体积**：方案 A 会到约 740KB；离线交换和邮件附件都受影响。坚持方案 B 并在步骤 2 设 ≤80KB 门槛。
5. **异步确认改变调用时序**：原 `confirm` 同步阻塞，改成 `await` 后，调用处之后的代码在用户回答前会继续跑；每处要把后续逻辑移到 `await` 之后，并防止重复点击（按钮在对话框打开期间禁用）。jsdom 无 `showModal` 时走回退。
6. **离线导出带入托管样式**：`snapshotHTML()` 克隆整个 DOM，目前只删除部分 `#pahub-*` 节点；需确认 `#pahub-banner-toolbar-style`、`#pahub-save-status-style`、`#pahub-comment-focus-style` 的去留，避免离线文件出现托管专用外观。
7. **性能**：`backdrop-filter` 只用于头部和底栏；评论卡不用模糊和位移动画（`comments-6000` 场景）。
8. **头部高度/布局断言**：网格背景、外边距若改变 `header.banner` 盒高度，会挂 phase8 的 ≤2px 断言；外边距不计入高度，但 padding 不能动。
9. **CSS 优先级**：模板内已有大量 `!important`（托管样式更多）。新层放在模板样式最后、运行时样式之前；必要时提高选择器特异性，不要新增 `!important`。
10. **用户内容字体**：不改 `.editor` 默认字体和 `PCF Serif` 名称，否则旧评论内容显示会变。
