# 开发与验证

[← 回到 kaipi for Android](../README.md)

## 架构

```text
Android Activity / 系统文件选择与剪贴板
    └─ 本地 WebView GUI（ui/）
        └─ Native.request → LocalCore → CPython 子进程 / 私有 stdin、stdout
            └─ core_bridge.Application
                └─ kaipi.core.Session / core.run_input
                   providers / catalog / settings / attachments
```

`core_bridge.py` 只做请求、结果与事件的数据转换。游标移动、嫁接验证、日志写入、历史压缩和并发控制都由上游 core 实现。「从这里继续」和「从这里探索」调用 `Session.go()` 切换上下文，不修改工作区文件。运行时入口 `main.py` 设置证书与配置目录，初始化空工作区的 Git，再运行桥接。

协议为 UTF-8 JSONL，请求含 `id/op/body`，响应含 `id/result` 或 `id/error`。回合事件走同一输出管道。回调只入队，不阻塞 core；工作线程退出后再发送 `settled` 快照，避免 GUI 在 core 尚忙时接受下一次操作。stdout 专用于协议，依赖诊断写 stderr，Java 只排空、不展示诊断流。停止和关闭使用 core 的停止机制，Activity 销毁时回收进程。

每个工作区使用独立 Python 进程与正确的工作目录；HOME 中共享服务商配置。旧版 `tabs` 中的工作区通过侧栏底部的工作区入口继续访问，`.kaipi` 历史不转换、不重写。原有核心包由上游 wheel 原样引入；Android 适配在包外。

## 界面模块

WebView 从本地资源加载原生 JavaScript 模块，入口为 `ui/app.js`。主题和语言脚本在首次绘制前恢复偏好。模块使用相对路径和明确的 `.js` 扩展名，预览与 APK 直接运行同一份源码。

| 模块 | 职责 |
| --- | --- |
| `bridge.js` | 连接状态、请求编号、响应匹配、超时和断开清理 |
| `store.js` | 保存最近一次 core 快照，统一处理修改操作返回的快照 |
| `conversation/turn.js` | 发送、重试、停止、事件合并和超时后的状态核对 |
| `conversation/composer.js` | 会话草稿、附件、探索模式和输入控件 |
| `conversation/messages.js`、`header.js`、`sessions.js` | 消息正文、标题栏和会话列表 |
| `context/` | 树的布局展示、缩放、节点详情及操作 |
| `settings/`、`workspace/` | 初次引导、供应商、偏好、版本更新和文件管理 |
| `components/`、`navigation.js` | 对话框、焦点、提示、侧栏与边缘手势 |

界面只读 core 快照。发送和重试从提交起共用同一回合对象，控件通过 `busy()` 判断能否操作。停止只发出请求，收到 `settled` 快照后再开放下一轮。确认超时时只查询状态，迟到的响应不能影响其他回合。引擎首次就绪时保留用户已输入的内容，提交确认只清理本轮的附件和未经后续编辑的文字。

对话视图按路径复用开头连续且展示内容未变的回合。重试按钮单独更新。`text_delta` 只更新当前响应的临时 Markdown，按帧渲染。`text` 是完整文本块，收到后替换预览。最终历史及中断时保留的部分输出均以 `settled` 为准。工具展开状态跟随回合和调用顺序，同名命令互不影响。新增历史消息字段时，若它会影响渲染，请同步检查 `sameTurn` 的比较条件。

弹窗关闭时移除表单。异步操作完成后，只有原控件仍在当前弹窗中，才能关闭弹窗或更新表单。供应商草稿仅供同一次编辑时切换服务商使用。

侧栏沿用 core 提供的会话顺序和标题。当前会话直接读内存，其他会话通过 `Cursor.info()` 读取标题与轮数，由 core 管理缓存。无法解析的日志在侧栏标记不可用，原文件保留。

切换会话时由 `Session.resume()` 恢复节点位置和待嫁接内容。移除待嫁接节点调用 `Session.ungraft()`。引擎正常退出时调用 `Session.close(keep_empty=True)`，保留与草稿关联的空会话。Android 不自行写入游标或修复日志。

`style.css` 定义基础样式和主题变量，`styles/` 按组件组织样式。通用窄屏规则先加载，首次引导和文件确认层再定义各自的布局。旧版 WebView 对 `inset` 和 Flexbox 的 `gap` 支持有限，修改浮层或按钮时需检查实际触摸范围和间距。

Markdown 由 `render.js` 渲染。旧版 WebView 缺少 Marked 所需的 `Array.prototype.at` 时，应用在自己的页面内提供兼容实现。单段解析失败时，显示经过 HTML 转义的原文，其他回合仍可阅读。

## core 边界约定

kaipi Android 不得修改任何 kaipi 层的代码，只能原样引入上游版本。
禁止直接补丁、构建时改写、运行时 monkey patch，以及在桥接层复制或替换 core 逻辑。
发现 core 的问题、局限或接口需求时，应先定位、复现并向用户反馈，由用户在 kaipi 的迭代 session 中修复；不得从 Android 项目的任务中直接修改上游仓库或创建 core 修复 PR。
用户完成上游修改并要求更新后，Android 侧再原样引入并验证集成。具体工作约定见 [AGENTS.md](../AGENTS.md)。

## 语言与首次引导

`ui/locale.js` 只翻译静态界面文案和模板的字面片段，模板插值中的用户消息、代码、名称与工具输出保持原样。
首次语言选择必须明确确认；供应商引导可稍后完成。`preferences` 操作验证语言与完成标记，写入共享 settings，
不改写会话日志。WebView 缓存让界面先显示已选语言，核心设置用于恢复与跨重启一致性。

供应商、模型、语言、主题、工作区与确认界面都由 GUI 绘制，表单使用行内错误提示。
引擎状态和游标状态共用输入框上方固定高度的一行，加载结束不改变页面几何位置。
官方 kaipi SVG 原样打包；Android launcher 的 VectorDrawable 使用同一组路径与圆形几何。

## 应用层指令

core 的 `app_instructions` 是可选的创建会话参数。Android 通过此公开接口为首次工作区会话与显式新建的对话注入运行环境说明：Android/API/架构、本地执行、`/system/bin/sh`、Python/Git、工作区与 HOME，以及按实际工具结果判断可用能力。主机预览不注入 Android 说明。

恢复已有会话时不传该参数，沿用 core 保存的完整指令快照，旧日志缺少该字段时按上游默认值读取，不迁移或重写原始日志。Android 的「开启新对话」使用公开的 `Session(cwd, new=True, app_instructions=...)` 创建当前 Android 环境的新快照；重试与切回旧会话继续使用各自冻结的指令。会话创建、空会话清理和保存仍由 core 执行。此次不新增指令配置界面。

## 当前路径与自动压缩

上下文用量读取 `Session.state()["burden"]`，对应当前路径。当前路径是否已使用压缩摘要以 `Session.checkpoints().active` 为准。界面展示压缩进度、结果和工具输出缩短提示，历史视图仍从原始节点读取。自动压缩、流式输出开始前的网络重试和停止均由 core 管理。

## 重试

普通发送和重试分别调用 core 的公开 `Session.start()`、`Session.start_retry()`，共享停止与事件生命周期。
桥接仅接收无参数的 `retry` 请求；可用性来自 core 状态中的 `retryable`，不接受任意节点 ID。
core 负责恢复原输入、附件及嫁接快照、保留主干或探索身份、验证会话位置并创建新的尝试。
桥接不改游标、不拼接重试上下文、不重新解析附件，也不执行 CLI 命令。

`latest_attempt` 只是最新尝试的展示数据；进程中断而只留下请求快照时，仍使用 core 的文本过滤函数展示原问题。
失败或停止后保留恢复卡片；成功回答旁提供重跑操作，其他历史节点没有重试入口。
重试使用当前模型并保留新草稿。收到带 `command_started` 的中断事件后，恢复卡片会提醒用户先检查工作区。可能执行过工具时，重试前还会弹出确认窗口。
请求确认超时只同步执行状态，不自动重新发送；界面重连后依据 core 状态恢复。

## 文件交付

工作区仍位于应用私有的 `files/workspaces/<UUID>/`，不迁移旧数据。菜单「工作区文件」独立于 core 进程浏览目录；Markdown 相对文件链接及工作区内的 `file:` 链接由 Android 接管。新会话的应用层说明约定交付真实文件与相对 Markdown 链接，并说明 HTML 预览离线运行。

`WorkspaceStorage` 限制路径和符号链接目标必须留在当前工作区，隐藏并拒绝 `.git`、`.kaipi` 内部数据。HTML、图片与文本使用独立的 `FilePreviewActivity`，其 WebView 无任何 JavascriptInterface，禁用 file/content 访问，只提供工作区资源；HTML 允许本地脚本，CSP 阻止网络资源、联网请求、嵌套页面和 Worker。外链须用户点击后交给系统浏览器。文本按内容转义展示，最大预览 2 MiB，大文件仍可保存、分享。

PDF、Office、音视频等交给系统支持的应用打开。打开与分享先建立只读缓存快照，通过独立的 FileProvider 临时授予单个 URI 的读取权限，不公开工作区目录或 HOME。找不到支持的应用时给出保存提示。

预览页面通过进程内的 `ConversationActivity` 订阅 Android 侧已有的回合活动状态：仅当前台仍有对话运行时亮屏，终态或切到后台立即解除。它不启动、重试或推断任何 core 回合。

保存操作在 Android 10+ 使用 MediaStore Downloads，写入 `Downloads/kaipi`，完成后才公开条目，失败时删除未完成条目；Android 8/9 请求系统写入授权，显式创建新文件，重名自动编号。目录保存为 ZIP，保留相对路径，跳过符号链接与 core 内部目录。保存和分享均创建副本，不改动源文件或会话。

独立预览页的工具栏使用与主题一致的按压涟漪和系统轻触触觉反馈，遵循设备的触觉设置。保存中禁用重复保存并显示状态；写入完成后通过 Toast 显示公开目录和实际文件名（包括重名编号），失败时显示错误。Android 10+ 从已发布的 MediaStore 条目读取保存位置，元数据不可用时仅提示目录；旧系统使用实际创建的文件名。

文件条目另有删除按钮，使用独立的自绘确认卡片列出文件名，明确提醒「删除后无法恢复」。取消、关闭或返回只取消确认，文件浮窗保留；确认后禁用重复提交，成功才刷新原目录并提示。失败或结果未确认时只能返回列表重新检查，不自动重发删除。

删除只接受列表提供的工作区、相对路径和文件身份摘要（路径、file key、创建/修改时间与大小），拒绝变化或替换的文件、符号链接、目录、越界路径及 `.git`/`.kaipi`；工作区切换后拒绝旧确认。排队请求超过 15 秒不再执行，避免文件保存等慢任务之后延迟删除。删除不经过 core，不改会话记录，不提供回收站或撤销，也不递归删除文件夹。

## 构建

需要 Linux、Python 3.11+、uv、Node.js、JDK 17+、Rust 1.90、Android SDK 35 / Build Tools 35.0.0、NDK 27.0.12077973 和 Android SDK 中的 CMake 3.22.1。构建目标 Android 8.0+，包含 arm64-v8a / x86_64。建议使用最新 Android System WebView。

```sh
npm ci --ignore-scripts
npm run assets
rustup toolchain install 1.90.0 --profile minimal
python3 scripts/build-runtime.py --sdk "$ANDROID_HOME"
./gradlew :app:assembleDebug :app:lintDebug
```

图片附件由上游 core 的默认解析器处理。`scripts/build-runtime.py` 根据 `vendor/kaipi/uv.lock` 构建 Pillow 和 pillow-heif，两个 ABI 共用 Python 源码，各自加载原生扩展。JPEG、WebP、ICC 色彩管理和 HEIC 解码库的源码及校验值固定在 `scripts/runtime.lock.json`。更新这些依赖后需重新构建运行时。

APK：`app/build/outputs/apk/debug/app-debug.apk`。版本为 0.4.0，包名与固定签名不变，可覆盖升级。

版本策略：仅在用户明确指定时修改 `versionName` 和 `versionCode`。日常修改、提交与 Actions 构建均保持当前版本；Actions 的运行编号仅用于区分下载产物，不作为应用版本号。

签名策略：沿用仓库中的固定开发密钥，不在 Actions 或发布时生成、替换密钥，也不对产物重新签名。
证书 SHA-256 为 `1cfa8d84d9e502f1c7dc9db65c8bf080d350362510a8af5e16af6d9747b36283`，与第 4 次 Actions 起的构建保持一致。
CI 的 APK 检查会验证签名并比对该指纹，发现变化即失败；GitHub Release 使用通过检查的 Actions 原始 APK。

更新 core：

```sh
python3 scripts/update-core.py v0.5.2
```

当前引入 kaipi core **0.5.2**，固定上游 `c8be08e1e81c32088199a33f784782379b997c34`。打包文件已与官方 release wheel 逐字节核对一致。脚本原样引入 wheel 和发行元数据，记录精确提交、许可证与依赖锁文件。更新后需重新构建运行时并验证桥接、Android 原生依赖和 APK。不要直接修改 `runtime/kaipi/`。

安装新 APK 时，运行时代码根据内容摘要更新，HOME、工作区和 GUI 文本草稿保留。应用内「检查更新」更新的是整个 Android release APK，core 随 APK 原样更新，不独立在线替换。

## 平台体验

- 窄屏可从应用内容区左上角宽 72 CSS px、高 200 CSS px 的区域向右拉出菜单，跟手拖动并按距离/速度决定展开或回弹；纵向滑动、控件、长按和双指不会触发，模型按钮正常接收点击。WebView 的标准 viewport 下 CSS px 对应 dp，Android 10+ 同步申请左上角宽 72 dp、高 200 dp 的系统手势排除区，两者均按当前视口尺寸裁剪，避免随屏高 1/3 变化而超出系统每侧 200 dp 的纵向上限。弹窗、首次引导与上下文树打开时停用，取消/窗口尺寸变化/切后台时清理，其余边缘继续保留返回手势。

- 官方图标来自 kaipi `c710df6ece355390e6debdc0cf54949ebef256e1` 的 `docs/assets/kaipi-logo*.svg`，UI 与 README 原样复制；桌面 vector 保留同一几何和探索分支渐变，仅增加底色与留白。
- 前台窗口在任一工作区仍有对话运行时设置 `FLAG_KEEP_SCREEN_ON`；发送等待确认也计入。完成、失败、取消确认、引擎断开/关闭后解除。点击停止本身不视为已终止；退到后台立即清除窗口标志，返回时按真实状态恢复。不申请 CPU wake lock，也不主动唤醒已被用户关闭的屏幕。
- 更新独立于 core，读取 GitHub `releases/latest`，只选择稳定 release 的唯一 APK。按数字版本比较；Downloads 下载由系统 DownloadManager 管理，记录 APK asset ID、大小和摘要对应的下载 ID。重复点击、Activity 重建、安装授权被拒绝或取消安装均复用这条记录；失败/丢失/损坏文件才重新下载。
- 安装前复制到私有临时缓存，验证 release 摘要（如有）、大小、包名、版本和当前应用的签名，并通过只读 FileProvider URI 交给系统安装器。Downloads 原文件保留。Android 8/9 需要公开 Downloads 写入权限；安装未知来源应用的授权由系统完成，授权后返回继续安装。
- 更新界面、进度与错误使用应用内对话框并支持中英/主题；下载由系统继续，不在后台主动弹出安装器。

## 验证与预览

```sh
npm test
sh scripts/test-host.sh
python3 tests/test_runtime_package.py
./gradlew :app:testDebugUnitTest
# 在已启动的 APK 中验证 Android CPython、TLS、本地 shell、Git 与会话：
python3 scripts/test-android.py
# 完整协议 / 拒绝不可信证书测试（包含 Anthropic SDK）：
python3 scripts/test-android.py --suite full
```

桥接测试使用真实 core、JSONL、Git 和独立子进程，覆盖树操作、流式响应与中止、模型错误、自动压缩、日志恢复、配置保密、主题持久化与附件验证。APK 测试验证资源、图片解码依赖、ABI、版本摘要及 GUI 入口。设备测试通过本地 HTTPS 模型服务核对普通 JSON 与 SSE 流式回复、PNG 附件的校验、发送与重试内容。

浏览器交互测试需要 Playwright 的 Chromium，以及安装了 kaipi 依赖的主机 Python：

```sh
npx playwright install chromium
KAIPI_TEST_PYTHON=.tools/host-tests/bin/python node tests/gui-layout.mjs
KAIPI_TEST_PYTHON=.tools/host-tests/bin/python node tests/gui.mjs
KAIPI_TEST_PYTHON=.tools/host-tests/bin/python node tests/conversation.mjs
KAIPI_TEST_PYTHON=.tools/host-tests/bin/python node tests/onboarding.mjs
KAIPI_TEST_PYTHON=.tools/host-tests/bin/python node tests/retry.mjs
KAIPI_TEST_PYTHON=.tools/host-tests/bin/python node tests/platform-ui.mjs
KAIPI_TEST_PYTHON=.tools/host-tests/bin/python node tests/menu-gesture.mjs
KAIPI_TEST_PYTHON=.tools/host-tests/bin/python node tests/workspace-files.mjs
```

可用 `CHROMIUM_BIN` 指定已有 Chromium。测试覆盖真实 adapter/core 调用、手机布局、树操作、停止、草稿、模型界面、主题持久化、系统主题跟随和减少动态效果。

`gui-layout.mjs` 检查 320 至 1280 CSS px 的 10 档宽度，覆盖 800/801 和 959/960 两组面板切换边界。附件、探索和发送（停止）按钮均为 34 px 高，高亮时上下边缘对齐。发送按钮宽 34 px，图标为 18 × 18 并居中。测试在触摸按压效果结束后测量，检查按钮间距、键盘展开时的标题位置、弹窗和上下文树操作区，并在控件中心和四边内侧做命中测试。布局断言失败时，截图随 Actions 的构建报告保存在 `app/build/reports/gui-layout/` 下。

每档宽度分别在常规 Chromium 和模拟 WebView 83 部分限制的环境下运行。`tests/webview.mjs` 模拟缺少 `Array.at`、`inset`、`dvh` 和部分 Flexbox 容器的 `gap` 支持，以及旧版按钮的默认对齐方式。系统输入法和实际 WebView 仍需在 Android 上验证。

开发预览使用隔离的临时工作区与固定测试模型，**只用于开发，不连接真实服务商，不包含在 APK 中**：

```sh
.tools/host-tests/bin/python scripts/preview.py --seed
```

## 既有版本验证记录

- 平台：62 项 JVM/Robolectric 用例（60 通过，2 项按 Android API 条件跳过），覆盖 Android 9/13 的亮屏窗口生命周期、完成/失败/取消、迟到确认、公开 Downloads、下载复用、安装授权/取消、文件丢失、APK 替换和摘要拒绝，以及文件路径边界、只读分享、Downloads 保存/失败清理、ZIP 资源保留、独立预览无桥接接口与亮屏状态。预览页测试覆盖保存/分享触觉反馈、保存中禁用、中英成功/失败 Toast 和重名后的真实保存位置。更新菜单的中英/主题/窄屏及语言图标对齐、键盘展开标题位置回归通过。Robolectric 结果不等同于真机安装器验收。

- 主机：18 项桥接集成测试、3 项树布局测试通过；桥接回归覆盖历史列表缓存失效、异常日志隔离、非 UTF-8 stdout/stderr、正常中文、对话完成、历史重载及继续下一轮，以及重试的快照恢复、身份保持、并发占用和上下文拒绝。浏览器端到端验证了会话、树操作、停止、加载期与发送确认期的草稿、HTML 安全渲染、主题保存与系统跟随、窄屏键盘和减少动态效果；重试浏览器测试还覆盖失败卡片、附件、刷新恢复、草稿、双击防重、确认超时、工具确认和中英主题切换。
- 双架构 debug APK 构建、8 项 APK 完整性/ABI/上游 wheel 一致性及固定签名检查通过；Android lint 为 0 errors、3 warnings。
- Android 11 x86_64 模拟器验证了从系统文件选择器添加和移除 PNG。设备端还验证了 JPEG、WebP、GIF、HEIC、含 ICC 色彩配置的 PNG 和带旋转信息的 WebP。通过本地 HTTPS 服务确认 PNG 的原始数据随消息发送，重试请求完整保留图片。
- 此前版本的 Android 11 x86_64 软件模拟器验收：GUI 与真实 core 连接成功，旧工作区恢复；独立 CPython、原生模块、shell、Git、会话保存、可信 HTTPS 与拒绝不可信证书、Anthropic/OpenAI 兼容模型请求、桥接执行与主题持久化均通过。模型是本地 mock，没有使用真实服务商 API key。
- 云环境无 KVM，软件模拟器上的初次导入明显慢于正常设备；此结果不代表真机启动性能或中文输入法已验收。

## 当前限制

- 图片能否由模型识别取决于所选模型的视觉能力。部分 Office 文档转换依赖仍未移植，不支持的文件会在提交前报错。
- 探索分支通过 Git 检测工作区变动并提醒用户。切换节点不会恢复文件，旧版的 Git 快照保持原样。暂不提供 HTTP/SSH clone/fetch 的完整运行依赖。
- 没有后台保活服务。Android 结束应用后，已落盘历史可恢复，正在执行的回合不能保证继续。
- 文本草稿可跨重启恢复；附件草稿只在当前应用生命周期内保留。
- 部分兼容端点只返回完整 JSON，此时整段显示回复。停止不会撤销已经执行的命令或文件变更。
- 尚需 arm64 真机、不同中文输入法、文件选择器及无障碍服务的交互验收。浏览器检查不能代替这些验收。

CI 在 push/PR 时构建双架构运行时，执行主机测试、浏览器交互测试、Android lint 和 APK 完整性检查，然后提供调试 APK。模拟器/真机验收单独执行。

许可证：上游 kaipi 为 MIT；CPython 来自 Chaquopy Android 构建，Git 使用 GPLv2。精确版本与源码地址在 `scripts/runtime.lock.json`、`scripts/build-runtime.py` 和 `app/src/main/assets/licenses/`。发布时需履行各依赖的许可证和对应源码提供义务。

## 许可证与分发

本项目原创代码采用 [MIT 许可证](../LICENSE)，许可证副本随 APK 打包在 `licenses/kaipi-android.txt`。
第三方组件保留各自的版权声明与许可证，不因本项目采用 MIT 而改变。
用于安全共享安装包的 AndroidX FileProvider 及其运行依赖采用 Apache 2.0，许可证和组件说明随 APK 的 `licenses/AndroidX.txt` 打包。
上游 kaipi 许可证见 [vendor/kaipi/LICENSE](../vendor/kaipi/LICENSE)。
CPython、Git 及其他依赖的许可证保存在 APK 的 `licenses/` 与各 Python 发行元数据中。
图片解码组件的许可文件随 APK 打包在 `licenses/images/`。本应用使用 libjpeg-turbo。This software is based in part on the work of the Independent JPEG Group.
libheif 和 libde265 以独立动态库分发，采用 LGPLv3。Git 使用 GPLv2。发布 APK 时需履行对应源码提供义务。
精确下载地址、校验值与构建选项见 `scripts/runtime.lock.json` 和 `scripts/build-runtime.py`。
