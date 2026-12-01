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
└── tests/              # 基于 Node 内置 test runner 与 jsdom 的单元测试
```

## 本地开发

需要 Node.js 20 及以上版本：

```sh
npm ci --ignore-scripts
npm run check      # 校验 manifest、权限边界、资源引用、JS 语法与 TypeScript checkJs 类型检查
npm run typecheck  # 单独运行零构建 TypeScript checkJs 静态类型检查
npm test           # 运行全部单元测试
npm run preview    # 使用内置 mock 数据预览弹窗与同步播放器页面
npm run merge      # 调用本地 FFmpeg 批量合成整门课双画面视频（-- --help 查看选项）
npm run build      # 生成精简版扩展 ZIP 安装包
```

在浏览器调试时，打开 `chrome://extensions/`（或 `edge://extensions/`），开启开发者模式后直接加载仓库中的 `extension/` 目录；每次修改后点击扩展卡片的「重新加载」即可生效。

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
