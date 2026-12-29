# 开发与发版指南

## 目录结构

```text
.
├── .github/            # CI、自动 Release 工作流与 Issue/PR 模板
├── docs/               # 文档与 README 配图
├── extension/          # 可直接加载到 Chrome / Edge 的 Manifest V3 扩展源码
│   ├── lib/            # 核心模块（同步播放器、课程目录、整课批量下载队列、观看进度、字幕、后台控制器）
│   └── vendor/         # 第三方依赖（Artplayer 5.4.0，MIT）
├── scripts/            # 校验、本地预览、FFmpeg 双画面批量合成、版本号同步、打包与 Release Notes 生成脚本
├── tests/              # 基于 Node 内置 test runner 与 jsdom 的单元测试
├── types/              # TypeScript checkJs 使用的类型声明
└── tsconfig.json       # 零构建 checkJs 静态类型检查配置
```

## 本地开发

需要 Node.js 20 及以上版本：

```sh
npm ci --ignore-scripts
npm run check      # 校验 manifest、权限边界、HTML 资源引用与 CSP、extension/**/*.js 与 scripts/*.mjs 语法及 TypeScript checkJs 类型检查
npm run typecheck  # 单独运行零构建 TypeScript checkJs 静态类型检查
npm test           # 运行全部单元测试
npm run preview    # 使用内置 mock 数据预览弹窗与同步播放器页面（默认 http://127.0.0.1:8849/）
npm run merge      # 调用本地 FFmpeg 批量合成整门课双画面视频（-- --help 查看选项）
npm run build      # 生成精简版扩展 ZIP 安装包
```

在浏览器调试时，打开 `chrome://extensions/`（或 `edge://extensions/`），开启开发者模式后直接加载仓库中的 `extension/` 目录；每次修改后点击扩展卡片的「重新加载」即可生效。

### 界面结构与架构约定

- **零构建 Manifest V3 与 CSP**：`extension/` 下保持原生 ES Module 与 CSS，无打包步骤；`popup.html` 与 `player.html` 禁止内联 `<script>` 与远程可执行脚本。
- **弹窗（`popup.html` / `popup.js`）**：顶部 `#header-pill` 根据当前标签页识别状态显示 `非回放页` / `等待识别` / `已就绪`；主区域包含可编辑课程名、看课入口按钮（双路为`同步看课`，单路为`单画面看课`）以及「`当前课次` / `整门课`」分段标签切换。
- **播放器（`player.html` / `player.js`）**：顶栏提供 `课程目录`、`交换主副画面`、`字幕复习` 以及 `深色剧场` / `浅色看课` 主题切换（`#toggle-theme`，偏好保存在 `window.localStorage` 的 `xdzk:player-theme`，不写入 `playerPrefs:v1`）；右侧为统一侧栏（`#playlist-panel` / `#review`），通过顶部标签在 `课程目录` 与 `字幕复习` 之间切换。

### 本地界面预览（`npm run preview`）

`npm run preview` 会启动本地 HTTP 服务（默认端口 `8849`，可通过 `XDZK_PREVIEW_PORT` 覆盖）并注入 `scripts/preview-mock.js` 模拟扩展消息与播放状态，支持通过 URL 参数直接切换常见界面场景：

| 预览地址 | 模拟场景 |
| --- | --- |
| `/popup.html`（或 `/`） | 默认双画面课次弹窗（`已就绪`） |
| `/popup.html?single=1` | 单画面课次弹窗（显示`单画面看课`） |
| `/popup.html?course=1` | 直接打开「整门课」批量下载目录 |
| `/popup.html?course=1&batch=1` | 整门课后台队列下载中状态 |
| `/popup.html?course=1&failed=1` | 整门课队列含失败/跳过/已取消项，可预览「重试未完成」 |
| `/popup.html?failed=1` | 当前课次单路下载中断（`SERVER_FORBIDDEN`）卡片错误状态 |
| `/popup.html?empty=1` | 已打开回放页但暂未识别到视频（`等待识别`） |
| `/popup.html?unsupported=1` | 非智课回放页提示（`非回放页`） |
| `/player.html?id=demo` | 双画面专注看课播放器（含课程目录、字幕复习与深色剧场切换） |
| `/player.html?id=demo&single=1` | 单画面专注看课播放器 |
| `/player.html?id=demo&failed=1` | 视频源失效且自动续签失败后的可恢复错误与重试/切课操作条 |

## 提交规范（Conventional Commits）

为保证自动生成的 GitHub Release 更新说明对中文用户友好，提交信息统一采用**「英文类型前缀 + 中文摘要」**格式（`type(scope): 中文描述`）：

- `feat: 支持单流课程回放与双流无缝降级`（进入发版说明的「新增功能」）
- `fix: 修复后台唤醒或源刷新后的字幕与时钟失步`（进入发版说明的「问题修复」）
- `refactor: 拆分播放器控制模块并开启 checkJs 类型检查`（进入发版说明的「其他改进与文档」）
- `chore: release v0.7.0` 或 `chore: 发布 v0.7.0`（纯版本号递增提交会在发版说明中自动过滤）

## 发布新版本

1. 使用内置脚本同步更新 `package.json`、`package-lock.json` 与 `extension/manifest.json` 的版本号：
   ```sh
   npm run version:bump -- 0.6.0
   # 也支持按语义化快捷递增：patch / minor / major
   npm run version:bump -- patch
   ```
2. 运行 `npm run check && npm test && npm run build` 确认全部通过。
3. 提交并合入 `main` 分支后，`.github/workflows/release.yml` 会自动创建 tag、按提交分类生成中文更新说明，并发布包含 `xdzk-recorder-<版本号>.zip` 与 `xdzk-recorder-latest.zip` 附件的 GitHub Release。
