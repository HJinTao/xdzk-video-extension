# 西电智课 · 录播助手

[![CI](https://github.com/Pais1ey/xdzk-video-extension/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Pais1ey/xdzk-video-extension/actions/workflows/ci.yml)
[![Release](https://github.com/Pais1ey/xdzk-video-extension/actions/workflows/release.yml/badge.svg?branch=main)](https://github.com/Pais1ey/xdzk-video-extension/actions/workflows/release.yml)

[下载最新版 ZIP](https://github.com/Pais1ey/xdzk-video-extension/releases/latest/download/xdzk-recorder-latest.zip) · [最新 Release](https://github.com/Pais1ey/xdzk-video-extension/releases/latest) · [安装与升级](#安装与升级) · [开发文档](docs/DEVELOPMENT.md) · [MIT License](LICENSE)

面向 Chrome / Microsoft Edge（114+）的西电智课回放增强扩展：

- **双路 / 单路专注看课**：课件与教室画面同步播放、互换主副视图、选听声音、时间偏移校准，单路课次无缝兼容。
- **课程目录与观看进度**：播放器内直接切换同课程课次、5 秒倒计时自动连播、断点续播与已看状态管理。
- **字幕复习与原片下载**：自动加载课程字幕并按关键词/时间点跳转，支持导入本地 SRT/VTT 字幕及批量下载 MP4 原片。
- **偏好记忆与自动恢复**：自动记住倍速、音量、声道与偏移设置；签名过期或休眠唤醒后自动续签并重新对齐。

## 安装与升级

### 首次安装

1. 下载最新安装包：[xdzk-recorder-latest.zip](https://github.com/Pais1ey/xdzk-video-extension/releases/latest/download/xdzk-recorder-latest.zip)（更新日志见[最新 Release](https://github.com/Pais1ey/xdzk-video-extension/releases/latest)）。
2. 将 ZIP 完整解压到一个**长期保留**的文件夹（如 `Documents/xdzk-recorder/`），确认解压目录内直接包含 `manifest.json`。
3. 打开浏览器扩展页（Chrome：`chrome://extensions/`，Edge：`edge://extensions/`），开启**开发者模式**。
4. 点击**加载已解压的扩展程序**，选中包含 `manifest.json` 的文件夹，并将扩展固定到工具栏即可。

> [!TIP]
> 若直接 `git clone` 仓库或下载源码包，请在加载扩展时选择仓库内的 **`extension/`** 子目录。

### 从旧版本升级

1. 下载最新 [ZIP 安装包](https://github.com/Pais1ey/xdzk-video-extension/releases/latest/download/xdzk-recorder-latest.zip) 并解压，将里面的文件**直接覆盖到原来的扩展文件夹**（源码加载直接 `git pull`）。
2. 打开扩展管理页，点击本扩展卡片上的**重新加载**，并刷新已打开的课程回放页即可。

> [!IMPORTANT]
> **升级时请勿删除原文件夹，也不要先移除扩展再换路径重新加载。**
> 观看进度与播放器偏好由 Chrome / Edge 根据**插件 ID** 保存在本地，而未打包扩展的插件 ID 由文件夹路径决定。覆盖原文件夹并点击「重新加载」可保持插件 ID 不变，原有观看进度不会丢失；若删除扩展或更换文件夹路径重新加载，浏览器会生成新的插件 ID，导致旧进度无法继承。

## 使用方法

### 1. 打开课程回放

登录[西电智课](https://xdspoc.xidian.edu.cn/) → **应用中心** → **录直播应用（学生）** → 打开任意课次的**观看回放**，然后点击工具栏中的扩展图标。若列表为空，先在原页面播放几秒再点**重新识别**。

![西电智课个人空间，左侧的应用中心和学在西电栏目中的录直播应用（学生）均用红框标出](docs/images/replay-entry.png)

### 2. 专注看课（双路 / 单路）

在扩展面板点击**同步看课**（单路与双路课程均支持），会在新标签页打开独立播放器：

![同步播放器主界面，左侧放大课件主画面，右侧显示教室副画面，底部控制条支持双路同步进度、切课、选听声音、倍速调节、双路字幕与自动连播](docs/images/synced-playback.png)

- **双路同步与校准**：支持两路画面取长播放、交换主副画面、选听任一通道或静音、0.25×–4× 预设/自定义倍速；若声画有固定时差，可在底部展开**视频源与时间校准**调整画面 2 偏移。
- **偏好记忆与焦点保护**：全局记忆倍速、音量、字幕开关与自动连播，按课程记忆声音通道与时间偏移；鼠标点击按钮后焦点自动交还播放器，防止按空格误触控件。

#### 快捷键

| 按键 | 功能 |
| --- | --- |
| `Space` | 播放 / 暂停 |
| `←` / `→` | 后退 / 前进 5 秒（按住 `Shift` 为 10 秒） |
| `↑` / `↓` | 增大 / 减小音量（±10%） |
| `[` / `]`（或 `Shift + ,` / `.`） | 按预设档位减速 / 加速 |
| `\` | 恢复 `1×` 倍速 |
| `F` / `M` | 全屏切换 / 静音切换 |
| `C` / `S` / `L` | 开关双路字幕 / 交换主副画面 / 展开或收起课程目录 |

### 3. 课程目录与观看进度

点击播放器右上角**课程目录**（或按 `L`）展开侧栏，自动加载同一门课程的全部课次，无需反复回到原网页切换：

![课程目录侧栏显示整门课程已看 16/40 节的总进度条、全部/未看完/已看完筛选、当前课次看到 06:22（12%）的进度条以及手动勾选按钮](docs/images/course-playlist.png)

- **无缝切课与自动连播**：可在目录中点击任意课次直接切换，或使用底部**上一节 / 下一节**按钮（双路与单路课次自动兼容）。开启**自动连播**后，当前课次播完会出现 5 秒倒计时自动衔接下一节。
- **进度记录与断点续播**：顶部统计整门课程的已看节数与总进度，并支持按**全部课次 / 未看完 / 已看完**筛选及**定位当前**。每节课会自动保存观看时间点与百分比，下次打开自动断点续播；**完整播完**自动标记为「已看完」，也可点击课次右侧的圆圈图标手动切换已看/未看状态。

### 4. 字幕复习

点击播放器右上角**字幕复习**（或在侧栏顶部切换标签），自动加载课程字幕。输入关键词或时间（如 `06:22`）点击即可跳转对应位置，取消**跟随播放**可自由翻阅；也支持导入本地 UTF-8 编码的 `.srt` / `.vtt` 字幕文件。

![字幕复习侧栏显示复习画面选择、课程字幕与导入字幕入口、搜索框、跟随播放开关以及高亮定位在 06:22 的字幕列表](docs/images/subtitle-review.png)

### 5. 下载录播

在扩展面板勾选需要的画面后点击**下载所选画面**，默认保存为原片 MP4 至浏览器下载目录的 `西电智课/课程名/`。点击画面右侧 **⋯** 可预览画面、修改保存名称、复制链接或单独下载。

## 常见问题

| 问题 | 处理方式 |
| --- | --- |
| 加载时提示找不到 `manifest.json` | 确认选择的是解压后**直接包含 `manifest.json`** 的目录（或源码仓库中的 `extension/`）。 |
| 升级后观看进度不见了 | 进度按插件 ID 存储，请确保升级时**直接覆盖原文件夹**并点击「重新加载」，不要删除原文件夹或更换加载路径。 |
| 扩展面板为空或只识别到一路 | 刷新回放页，在原页面播放几秒（双画面课可分别点播两路），再点**重新识别**。 |
| 播放或下载提示链接过期 / 403 | 播放器会自动尝试续签；若登录态已失效，请刷新学校原回放页重新登录，再点**重新识别**或**更新视频源**。 |
| 课程无字幕或两个 MP4 同名 | 无字幕可在**字幕复习**中导入本地 SRT/VTT；同名机位可在扩展面板预览后分别改名为「课件」「教室」。 |

## 隐私与开发

- **数据与权限**：扩展仅作用于 `newes.chaoxing.com` 与 `kdlbptvideo.xidian.edu.cn`，直连学校服务，不经过任何第三方服务器；观看进度与播放器偏好仅保存在浏览器本地（`chrome.storage.local`）。
- **本地开发**：需 Node.js 20+，常用命令如下，完整架构与自动发版流程见 [开发与发版指南](docs/DEVELOPMENT.md)。

```sh
npm ci --ignore-scripts
npm run check     # 校验 manifest、语法与 TypeScript checkJs 类型
npm test          # 运行单元测试
npm run preview   # 本地 mock 预览弹窗与播放器界面
npm run build     # 打包 dist/ 下的扩展 ZIP 安装包
```
