# DT 指纹浏览器 v3.2.0

## Chromium 内核指纹与网络兼容

- Chromium 默认启动不再注入冗余 `--user-agent`（保留内核原生 UA 与 `Sec-CH-UA` / `Full-Version-List` / `Bitness("64")` 一致性），并限制 `deviceMemory` 在合法 W3C 范围（4/8 GB），显著改善 Cloudflare Turnstile 等风控校验通过率。
- 强化 Chromium 认证 HTTP 代理本地中转桥（`chromium-http-proxy.js`）：支持带用户名/密码的 HTTP/HTTPS 代理，修复预连接中止异常、RFC 9110 `CONNECT` 响应头以及半关闭流截断问题。
- 重构 Chromium Canvas 兼容层（`canvas-compat.js`）：使用 WeakMap 掩码原生 `Function.prototype.toString`、清理扩展栈帧、补充 WebIDL receiver 与参数校验，覆盖 `HTMLCanvasElement` 与 `OffscreenCanvas` 的像素读回及 Blob 导出。
- 修正 Chromium 代理地址/端口校验、方括号 IPv6 支持、自定义启动参数引号保留与分流白名单规范化；打包为 `app.asar` 后准确读取外置 `scripts/cores.json` 中的内核版本号。

## 管理器性能与交互体验

- 环境列表全面重构为虚拟滚动与节点复用，配合 `statSignature` 文件缓存、事件委托与运行状态增量推送，2000+ 环境加载与滚动跳转保持毫秒级响应，批量全选精准作用于当前筛选视图。
- 新增独立云同步弹窗，彻底修复在旧设置窗内保存云同步参数时误清开机自启与字体设置的问题；新增一键批量恢复本地备份文件与云端单条备份删除功能（含 `/admin` 管理页删除）。
- 完善表单与交互细节：按 Chromium / Electron 内核自动区分仅支持 Electron 的选项、支持点击按钮选择扩展插件目录、补全空表格提示、支持 `Esc` 关闭弹窗与“全部停止”二次确认。
- 系统设置与环境变量读写改用 Win32 UTF-8 Registry API，修复中文 Windows 系统下 `reg.exe` 编码乱码、自启路径识别失败及 `WM_SETTINGCHANGE` 广播失效问题。

## 多窗口同步、浏览器运行时与代理引擎

- 修复 Electron 内核右键及顶栏前进/后退调用错误 API 导致无法导航的问题；修复离线导入 `pending_cookies.json` 被 `defaultSession` 提前消费清空的 bug；移除重复注册的新标签页监听。
- 修正键鼠同步中的滚轮方向反转、缺失 `keyUp` / 修饰键同步、后台标签误发事件以及导航重复广播问题；从属窗口全部断开时 IPC Hub 自动停止同步并通知主控端。
- 修复错误页“重新加载”与“返回本地指纹自测页”、地址栏本地地址/IPv6/搜索词跳转与停止加载状态卡死、外壳标题栏环境名 HTML 转义、以及 `Function` / Debugger 未 detach 的泄漏。
- 全面加固代理子系统：
  - `proxy-parser.js` 支持 IPv6、尾部路径、密码含 `@` 与严格端口区间校验；
  - `proxy-tester.js` 修复对端直接 FIN 时永久挂起及分包解析问题；
  - `socks5-bridge.js` 修复半关闭截断、超时清理与异常 CONNECT 响应透传；
  - 轮换代理调度器修复异步握手期间丢失 POST 请求体、上游 Socket 泄漏、IPv6 SOCKS5 编码错误、`round-robin` 模式失效与大池 O(N) 洗牌开销。

## CLI 与启动器加固

- 重构 `cli.js` 参数解析器：严格区分布尔开关与取值参数，支持 `--args "--window-size=..."`、空字符串清空（`--proxy ""` / `--notes ""`）、`=false` 布尔值与缺失取值报错防护，修复 `--json` 吞掉子命令、`-v` 劫持子命令、`theme set --manager` 及 `bookmark add dt://...` 问题。
- 加固 `Launcher.cs` 命令行参数转义，严格遵循 Windows `CommandLineToArgvW` 规则保留空参数、内嵌引号与尾部反斜杠。
- 加固 `cookie-helper.js`（正确保留 `expires: -1` / `session: true` 会话 Cookie、Netscape 空值往返与 IPv6 URL）、`icon-loader.js`、`fp-sdk/lib/automation.js`、`store.js` 与 `process-manager.js`。

## 下载

| 文件 | 内核 | 使用方式 |
|---|---|---|
| `DT-Fingerprint-Browser-v3.2.0-Full-Setup.exe` | Electron、Chromium | 双内核离线安装 |
| `DT-Fingerprint-Browser-v3.2.0-Setup.exe` | Electron | 标准安装，Chromium 按需准备 |
| `DT-Fingerprint-Browser-v3.2.0-Portable.zip` | Electron | 解压运行，Chromium 按需准备 |

