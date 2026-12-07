# WorkBuddy Proxy

把本机已登录的 **WorkBuddy（国内版）** 账号，通过一个本地 HTTP 代理接入 **Claude Code / IDEA CC GUI** 等 Anthropic 协议客户端，附带图形化设置界面。

代理只监听 `127.0.0.1`，不对外网开放；凭据不落盘、不下发，始终复用本机 WorkBuddy 桌面端的登录态。

```
Claude Code / CC GUI
        │  Anthropic 协议 (POST /v1/messages)
        ▼
127.0.0.1:8787   ← 本项目（协议翻译 + 流式适配 + 工具调用）
        │  OpenAI 协议 (SSE)
        ▼
WorkBuddy 上游（复用本机登录态与模型目录）
```

## 快速开始

### 方式一：下载现成的 exe（推荐）

1. 到 [Releases](../../releases) 下载 `WorkBuddyProxy.exe`
2. 前提：本机已安装 **WorkBuddy 桌面端并登录**
3. 双击运行，窗口状态显示「运行中」即可（默认端口 8790，界面会显示实际端口）
4. 在 CC GUI 里新增供应商：

| 配置项 | 值 |
|---|---|
| Base URL | `http://127.0.0.1:8790`（**不要加 `/v1`**，以界面显示为准） |
| API Key | 随便填（默认不校验） |
| 模型 | `deepseek-v4-pro`（主力）/ `deepseek-v4.1-flash`（轻量）；界面「刷新」可拉取当前账号最新目录 |

> Windows 若提示「已保护你的电脑」，点「更多信息 → 仍要运行」即可，exe 未做代码签名。

### 方式二：从源码构建

```bash
git clone https://github.com/xiaolin-zi/workbuddy-proxy.git
cd workbuddy-proxy
npm install
npm run dist     # Windows：产物在 dist/WorkBuddyProxy.exe
npm run dist:mac # macOS Apple Silicon：产物在 dist/mac-arm64/WorkBuddyProxy.app 及 zip
```

需要 Node.js 18+。开发调试直接 `npm start`。

## 设置项说明

| 设置 | 说明 |
|---|---|
| 监听端口 | 默认 8790，被占用时改一个（界面上的 Base URL 会同步显示实际端口） |
| API Key | 本机自用**留空**；仅用于防止同机其它程序随意调用 |
| 主 / 轻量模型 | **一般不用改**。CC GUI 里填的真实模型 id 会原样透传，这两项只用于映射 `claude-*` 这类名字 |
| 推理档位 | 不用管。个别模型缺省档位被上游拒绝时会自动补档重试 |
| 指定账号 | **多账号才需要**。填 vault 里的账号文件名，留空 = 自动用默认账号（不是手机号） |
| 开机自启动 | 勾选后写入 Windows 登录项 |

数据与日志：`%APPDATA%\WorkBuddy Proxy\`（`config.json`、`logs\main.log`）

## 特性

- **完整协议翻译**：Anthropic ⇄ OpenAI 双向转换，支持 `tool_use` / `tool_result` / `thinking` 块
- **动态模型目录**：`/v1/models` 与设置界面直接从当前 WorkBuddy 账号拉取最新模型（5 分钟缓存，失败时退回内置列表）
- **流式输出**：SSE 逐块转成 Anthropic event 流
- **零运行时依赖**：exe 自带全部依赖，不要求目标机器装 Node.js
- **多账号隔离**：各人用各自的 WorkBuddy 账号，额度互不影响

## 仓库结构

```
main.mjs          Electron 主进程：窗口、托盘、IPC、配置持久化、自启动
proxy-core.mjs    代理内核：可启停，协议翻译与上游调用
preload.cjs       渲染进程桥接
ui/               设置界面
vendor/           传输层（从 WorkBuddy 插件提取的运行时代码）
legacy/           早期命令行版本（cmd + js，无需安装，见其 README）
```

## 常见问题

**Q：同事能直接用我发过去的 exe 吗？**
可以。单文件自包含，但对方机器必须装好 WorkBuddy 桌面端并登录，代理需要读本机登录态。

**Q：报 401 / 提示重新登录？**
WorkBuddy 的登录态会过期，重新登录一次桌面端即可，代理会自动读到新凭据。

**Q：端口冲突怎么办？**
设置里换端口，CC GUI 里的 Base URL 同步改。

## 声明

本项目仅用于**本机个人开发场景**下复用自己已登录的账号，不做账号共享、不破解授权、不绕过付费。

`vendor/` 目录内容提取自 WorkBuddy 官方插件的运行时代码，版权归原方所有，此处仅为技术研究与互操作目的；如权利方有异议，会立即移除。

走的是客户端非官方接口，上游策略变动时可能失效，账号风险由使用者自行承担。

## License

MIT（仅适用于本项目自有代码，第三方内容除外）



# 我更新了什么？
1、原仓库使用的是静态的模型获取方式，我改成了动态模型获取方式，可以更适配更新后。
2、增加macOS的App导出适配。
