# 配置与调用边界

两个插件应从同一实例的依赖目录按包名加载，共享同一份 Media Core。Core 用 `MediaError` 的类身份区分错误，重复安装或单独链接源码可能把输入错误统一显示为 `BACKEND_UNAVAILABLE`。

## 配置

| 字段 | 默认值 | 用途 |
| --- | --- | --- |
| `executablePath` | 空字符串 | 可信浏览器的绝对路径。仅管理员配置，勿接受聊天输入 |
| `idleMs` | 5000 | 空闲回收间隔，0–60000 毫秒，0 表示用完即关 |
| `timeoutMs` | 15000 | 后端执行时限，100–30000 毫秒 |
| `markdownFontSize` | 18 | Markdown 正文字号，12–32 CSS 像素 |

Windows 自动查找 Program Files、Program Files (x86) 和 LocalAppData 下的 Google Chrome。Linux 查找 `/usr/bin` 下的 `google-chrome-stable`、`google-chrome`、`chromium`、`chromium-browser` 和 `chrome-headless-shell`。文件探测只检查路径和执行权限。进程启动后才确认浏览器版本。

2 核 2 GB 建议将 Core 的 `concurrency` 设为 1。每个实例复用一个浏览器，每次新建独立上下文和页面，上限 4 项。Core 将共享进程计为未知开销，按保守估算准入。管理页中的单任务进程统计不包含共享浏览器。每项任务按 192 MiB 加最大画布每像素 12 字节估算，Core 对未知开销加倍预留。空闲时最多留一个解析线程，和浏览器一起回收。任务结束及空闲期间每秒检查可用内存，低于 640 MiB 时提前回收。

## 输入与输出

请求使用 `op: 'render'` 和 `backend: 'media-renderer'`。传入字符串 `content`、`contentType`、整数 `width` 和下列一组高度参数。可选 `format` 仅支持 `png`。设备缩放为 1，默认白底，文档语言为简体中文。输出 `file.info` 含格式、宽高和字节数。读取后在 `finally` 中释放 `file`。

| 用途 | 参数 | 行为 |
| --- | --- | --- |
| 随内容排版 | `height: 'auto', maxHeight: 1200` | 按最大画布预留资源，字体与内嵌图片就绪后在同一页面测量，向上取整，至少 16 像素 |
| 固定海报 | `height: 450` | 保留整张画布，按模板的裁剪和定位规则显示 |

自动高度适合普通文档流，正文默认建立独立布局上下文以保留子元素边距和浮动。测量从 16 像素高的视口开始，最多三次。固定或粘性定位、随视口反复变化的布局返回 `INVALID`。检测到局部溢出裁剪、滚动或越界时返回 `LIMIT`。依赖 `vh`、高度媒体查询或绝对定位的海报建议指定固定高度。阴影、轮廓和 SVG 内部绘制不扩展布局边界，请在模板中留足内边距。

- HTML 支持静态排版、系统字体、内联 CSS、静态 SVG 基本图形与渐变。图片使用 `<img src="data:image/png;base64,…">` 或 JPEG。脚本、事件处理、跳转、外部样式、远程图片、文件、嵌套页面、SVG 动画和自定义字体资源会被拒绝或阻断。根元素由后端生成，样式放在正文或样式表中。
- Markdown 使用 markdown-it，支持标题、段落、列表、引用、表格、围栏代码、强调、链接文本和内嵌图片。原始 HTML 按文字显示。字号按插件实例配置，Core 不转发额外样式字段。
- HTML 上限 512 KiB，Markdown 上限 128 KiB，均按 UTF-8 计算。转换后的标记最多 1 MiB、6000 个节点、64 层、每个元素 48 个属性。最多 16 张内嵌图片，解码前二进制总量 256 KiB，单边 4096，累计 4194304 像素。
- 画布单边 16–4096 像素，最多 8388608 像素，PNG 最多 32 MiB。Core 设有更低限额时以较低者为准。自动模式按 `width × maxHeight` 校验像素数。超限请拆分内容。

```ts
const request = {
  op: 'render', backend: 'media-renderer', contentType: 'html',
  content: '<style>body{padding:24px;background:#f4f7fa}</style><h1>今日行程</h1>',
  width: 600, height: 'auto', maxHeight: 1024
} as const
```

## 失败与回收

调用方的 `timeoutMs` 覆盖 Core 排队及执行时间，不能大于 Core 配置。可通过 `signal` 或 `onTask` 收到的任务句柄取消。清理期间 `stats().draining` 仍占用名额。解析线程限时 3 秒，浏览器连接限时 8 秒，关闭页面上下文超过 1 秒会尝试收回整个浏览器，同实例其他在途任务也可能失败。进程异常退出后，新任务重新启动浏览器。

| 回执 | 处理 |
| --- | --- |
| `UNAVAILABLE` | 查看 `reason`。未注册为 `BACKEND_MISSING`，未开扩展为 `BACKEND_DISABLED`，能力不匹配为 `BACKEND_UNSUPPORTED`，移除或替换为 `BACKEND_REMOVED`。探测或启动失败时查插件日志、浏览器版本、系统库和沙箱 |
| `INVALID` / `LIMIT` | 检查静态标记、图片编码、字节数和布局。超出画布的错误包含测得尺寸 |
| `BUSY` / `RESOURCE` | 检查队列、调用方配额、输入和内存预算，按 Core 的 `retryable` 决定是否稍后重试 |
| `TIMEOUT` / `CANCELLED` / `CLOSED` | 任务已超时、取消或服务已关闭，丢弃该次结果 |
| `PROCESS` | 检查浏览器退出、页面异常和清理日志。回收失败时先确认所属进程及临时目录，再重载插件 |

浏览器以独立临时配置和调试管道启动。页面脚本、缓存、网络和下载均关闭。HTML 解析和 Markdown 转换在受限工作线程中完成。尺寸、时限及准入估算无法为任意复杂 CSS 提供操作系统级内存硬上限。对外提供渲染时应使用隔离账号和系统资源限制。

自动高度会检查实际文本行，拒绝负缩进导致的画布外裁剪及无法取得真实位置的定位或变换伪元素。此类布局请调整为正常元素，或明确使用固定画布。
