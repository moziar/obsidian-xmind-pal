# xmind pal for Obsidian

在 Obsidian 笔记中直接嵌入并预览 `.xmind` 思维导图文件。

[English](../README.md)

## 功能

- **代码块嵌入** — 使用 `` ```xmind-pal `` 代码块，在任何笔记中嵌入思维导图。
- **注释嵌入** — 使用 `%%xmind-pal%%` 注释进行轻量、无干扰的嵌入。在阅读模式下渲染，在实时预览中保持隐藏。
- **Frontmatter 属性支持** — 通过笔记属性（wikilink）引用 xmind 文件。
- **单个笔记支持多个嵌入** — 每个代码块或注释可以引用不同的属性或文件。
- **缩略图渲染（默认）** — 显示 XMind 生成的预览图。加载快、原生效果、无需网络。
- **交互式平移缩放画布** — 拖拽平移，`Ctrl/Cmd + 滚轮`缩放，双击复位，全程平滑缓动动画。
- **全屏查看器** — 在接近全屏的弹窗中查看导图，带缩放滑条；支持触控平移。
- **刷新按钮** — 外部编辑 `.xmind` 文件后强制重新读取，无需重新加载笔记。
- **稀疏图自动适配** — 自动缩小稀疏的思维导图，使字号与笔记正文保持协调。
- **单个嵌入高度自定义** — 通过 `height: N` 行为单个嵌入设置自定义高度。
- **在线渲染** — 通过 XMind 官方嵌入查看器渲染（完全还原 XMind 效果，需要网络），支持后台预加载。
- **工具栏** — 文件名以及全屏、刷新、外部打开按钮；始终显示、悬停显示或隐藏。

## 安装

### 社区插件市场（推荐）

插件已上架 Obsidian 官方社区插件市场：[community.obsidian.md/plugins/xmind-pal](https://community.obsidian.md/plugins/xmind-pal)

1. 打开 Obsidian → 设置 → 第三方插件 → **浏览**。
2. 搜索 "xmind pal"，点击 **安装**，然后 **启用**。

### 手动安装

1. 从 [latest release](../../releases) 下载 `main.js`、`manifest.json` 和 `styles.css`。
2. 在你的 Obsidian 库中，进入 `.obsidian/plugins/`。
3. 创建一个名为 `xmind pal` 的文件夹，并将三个文件复制进去。
4. 打开 Obsidian → 设置 → 社区插件 → 启用 "xmind pal"。

## 使用

插件支持两种嵌入方式：**代码块**和**注释**。两者都支持相同的文件引用语法。

### 代码块

在任意笔记中添加 `xmind-pal` 代码块：

### 1. 默认属性（空代码块）

使用设置中配置的属性名（默认：`xmind`）：

````
```xmind-pal
```
````

笔记需要包含一个带有 xmind 文件链接的 frontmatter 属性：

```yaml
---
xmind: "![[my-mindmap.xmind]]"
---
```

### 2. 自定义属性

指定其他属性名：

````
```xmind-pal
property: my-mindmap
```
````

### 3. 直接文件链接（嵌入语法）

````
```xmind-pal
![[diagram.xmind]]
```
````

### 4. 直接文件链接（wikilink 语法）

````
```xmind-pal
[[diagram.xmind]]
```
````

### 5. 直接文件路径

````
```xmind-pal
file: diagram.xmind
```
````

### 属性值格式

属性值支持以下任意格式：
- `![[file.xmind]]` — 嵌入 wikilink
- `[[file.xmind]]` — 标准 wikilink
- `file.xmind` — 裸文件名

### 单个嵌入高度自定义

在代码块内添加 `height: N` 行，可为该嵌入单独设置高度，优先于全局的**查看器高度**设置（限制在 100–2000px；非法值回退全局设置）：

````
```xmind-pal
![[diagram.xmind]]
height: 300
```
````

所有代码块语法（空块、`property:`、`![[...]]`、`[[...]]`、`file:`）以及 `%%xmind-pal%%` 注释均支持。

### 注释

使用 `%%xmind-pal%%` 注释进行更轻量的嵌入。注释仅在**阅读模式**下渲染，在**实时预览**中保持隐藏，让写作不受干扰。也可以放在 Callout 中使用。

```
%%xmind-pal%%
```

注释内支持与代码块相同的语法：

```
%%xmind-pal property: my-mindmap%%
%%xmind-pal ![[diagram.xmind]]%%
%%xmind-pal [[diagram.xmind]]%%
%%xmind-pal file: diagram.xmind%%
```

在 Callout 中使用：

```
> [!note] 思维导图
> %%xmind-pal%%
```

## 缩略图查看器

缩略图模式下，预览图渲染在交互式画布上：

- **平移** — 按住鼠标左键或右键拖拽，与 XMind 原生画布手势保持一致，操作习惯无需重新适应。
- **缩放** — `Ctrl/Cmd + 滚轮`，以光标位置为锚点（适配尺寸的 0.5×–2×）。
- **复位** — 双击（左键或右键），或使用角落的复位按钮；带短促缓出动画。

画布上方的工具栏左侧显示文件名，右侧依次为三个操作：全屏、刷新、外部打开。

- **全屏** — 在接近全屏的弹窗中打开同一画布，带缩放滑条，同样支持 `Ctrl/Cmd + 滚轮` 缩放。按 `ESC` 关闭；此处支持触控平移。
- **刷新** — 重新从磁盘读取 `.xmind` 文件并重渲染，在 XMind 应用中修改后无需重新加载笔记。
- **外部打开** — 使用默认应用打开文件进行编辑。双击工具栏区域有同样效果（仅在工具栏始终显示时可用）。

工具栏显示方式可配置：**始终显示**、**悬停显示**（悬浮在画布上方，不占用布局空间）或**隐藏**。

![preview](../docs/images/preview.png)

## 设置

| 设置 | 说明 | 默认值 |
|---|---|---|
| 语言 | 界面语言：自动（跟随 Obsidian）、中文或 English | 自动 |
| 默认属性 | 代码块为空时使用的 frontmatter 属性名 | `xmind` |
| 渲染模式 | 缩略图（XMind 预览图）或在线（XMind 嵌入服务） | 缩略图 |
| 区域 | XMind 嵌入服务区域：全球（`xmind.app`）或中国（`xmind.cn`）。仅在线模式下可见。 | 全球 |
| 启动时预加载查看器 | 启动时在后台加载 XMind 嵌入页面，让首次在线预览打开更快。仅在线模式下可见。 | 开启 |
| 查看器高度 | 嵌入查看器的高度（200–700px） | `500px` |
| 稀疏图自动适配 | 自动缩小稀疏的思维导图，使字号与笔记正文保持协调。仅缩略图模式下可见。 | 开启 |
| 显示工具栏 | 隐藏 / 始终显示 / 悬停显示 | 始终显示 |
| 双击打开 | 双击工具栏区域以默认应用程序打开 xmind 文件。仅在工具栏始终显示时可见。 | 开启 |

![setting_zh](../docs/images/setting_zh.png)

## 渲染模式

### 缩略图模式（默认）

读取 XMind 存储在每个 `.xmind` 文件内的预览图（`Thumbnails/thumbnail.png`），并渲染在交互式画布上。这是大多数用户推荐的模式。

- **优点**：加载最快、100% 原生 XMind 效果、无需网络、无隐私顾虑。支持拖拽平移、光标锚定缩放、动画复位、带缩放滑条的全屏查看器、单个嵌入高度自定义以及稀疏图自动适配。
- **缺点**：静态快照 —— 无法展开、折叠或点击单个节点；多 sheet 文件只显示第一个 sheet 的缩略图。编辑需要在 XMind 应用中打开文件。

### 在线模式

使用 [`xmind-embed-viewer`](https://github.com/xmindltd/xmind-embed-viewer) 库，通过 iframe 指向 XMind 嵌入服务来渲染 `.xmind` 文件。

- **优点**：可交互画布，支持平移、缩放和全屏；功能完整。
- **缺点**：需要网络访问；某些复杂结构（例如特定逻辑图）可能因上游库限制而渲染错误。

## 网络与隐私说明

- **缩略图模式**：无需网络访问。插件从库中读取 `.xmind` 文件并在本地提取嵌入的预览图。数据不会离开你的设备。

- **在线模式**：从 `https://www.xmind.app/embed-viewer`（全球区域）或 `https://www.xmind.cn/embed-viewer`（中国区域）加载 XMind 嵌入查看器。你的 `.xmind` 文件数据会通过 `postMessage` 发送到 iframe，并由 XMind 的 JavaScript 代码处理。需要保持网络连接。

本插件不包含任何遥测、分析或追踪功能。插件不会收集、存储或传输任何用户数据。

## 许可证

[MIT](../LICENSE)

## 致谢

- [`xmind-embed-viewer`](https://github.com/xmindltd/xmind-embed-viewer) (MIT) — XMind Ltd. 出品的 XMind 嵌入查看器库。
- [`fflate`](https://github.com/101arrowz/fflate) (MIT) — 101arrowz 出品的高性能 ZIP 解压库。
