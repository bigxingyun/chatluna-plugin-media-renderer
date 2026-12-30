# 开发验证

使用 Node.js 24 和非 root 账号，在源码目录执行以下命令。

```sh
npm ci
npm test
npm pack
```

宿主联调需一份已构建并安装依赖的 ChatLuna v2 和一个独立空目录。将 Media Core 0.2.0 与本插件的归档复制到空目录，按 README 安装。回到源码目录，设置下列环境变量后执行 `npm run test:host`。

- `CHATLUNA_V2_DIR` 指向宿主根目录。
- `RENDERER_FIXTURE_DIR` 指向装有两个归档的测试目录，需有 `package.json`。
- `CHROME_PATH` 指向可在沙箱中运行的 Chrome 159–160 或 headless shell。

测试仅在回环地址启动临时管理服务，使用真实 Loader 按包名加载插件。故障注入会终止本次测试创建的浏览器进程。仅在专用测试目录运行。Windows 依赖 PowerShell 和 CIM，Linux 依赖 `ps`。

每轮在测试目录的 `run-*` 下写入自动高度样图、固定画布对照图、`report.json` 和 `processes.json`。报告含 Core 任务归属、队列、错误、各图尺寸与 SHA256、首图及连续 24 次固定和自动渲染的耗时。浏览器 RSS 为进程工作集之和，共享页可能重复统计。采样峰值可能低于瞬时峰值。
