# Media Renderer

适用于 ChatLuna v2 的第三方 HTML / Markdown 转图片插件。

复用 Chrome / Chromium 完成渲染，由 [Media Core](https://github.com/bigxingyun/chatluna-plugin-media-core) 统一管理任务队列与资源。按需启动浏览器，默认空闲 5 秒后回收。

<p align="center">
  <img src="docs/examples/html.png" alt="HTML 渲染示例" width="48%">
  <img src="docs/examples/markdown.png" alt="Markdown 渲染示例" width="48%">
  <br>
  <sub>HTML 自定义图文 · Markdown 默认排版（Linux 自动高度实测）</sub>
</p>

## 使用

**环境要求：** Node.js 24+ · ChatLuna v2 / Cordis 4 · Media Core 0.2.0 · Chrome / Chromium 159–160（已实测 159）。

1. 在 ChatLuna 实例目录安装两个本地候选包（已有同版本 Core 时只需安装 Renderer）。

   ```sh
   npm install ./chatluna-plugin-media-core-0.2.0.tgz ./chatluna-plugin-media-renderer-0.2.0.tgz
   ```

2. 加载 Renderer，并在 Media Core 中启用扩展模式。

   ```yaml
   - id: media-core
     name: chatluna-plugin-media-core
     config:
       renderMode: extension
       concurrency: 1
   - id: media-renderer
     name: chatluna-plugin-media-renderer
     config:
       executablePath: ''
   ```

3. 前往 **任务 → 媒体调度 → 执行后端**，确认 `media-renderer` 可用。

> Linux 建议安装简体中文字体（Noto Sans CJK SC），并以启用浏览器沙箱的非 root 用户运行。默认自动查找系统 Chrome；使用独立 headless shell 时填写可执行文件绝对路径。2 核 2 GB 机器建议单并发。

## 插件开发者

通过 `ctx.inject(['media_core'], …)` 获取 Core 服务，并使用自己的固定插件 ID 绑定调用方。

```ts
import type { MediaCore } from 'chatluna-plugin-media-core'

export async function preview(core: MediaCore, signal: AbortSignal) {
  const file = await core.bind('route-notes').render({
    op: 'render',
    backend: 'media-renderer',
    contentType: 'markdown',
    content: '# 山野笔记\n\n- 溪谷薄雾\n- 云杉成林',
    width: 640,
    height: 'auto',
    maxHeight: 1200,
  }, { signal, timeoutMs: 10000 })

  try {
    return await file.bytes(8 * 1024 * 1024)
  } finally {
    await file.dispose()
  }
}
```

渲染 HTML 时，将 `contentType` 改为 `html`。输出高度可从 `file.info.height` 读取。需要固定画布时，改用 `height: 320` 并移除 `maxHeight`。超限返回 `LIMIT`。脚本与外部资源默认禁用。

[配置与 API 边界](docs/rendering.md) · [本地开发与测试](docs/testing.md) · [MIT License](LICENSE)

> 当前为开发测试版。Media Core 0.2.0 与 Renderer 均尚未发布至 npm，运行需要本地候选安装包。
