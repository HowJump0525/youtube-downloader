# 更新日志

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)：`主版本.次版本.修订号`。
破坏配置兼容性的改动才会升主版本；新增配置项、新增界面能力升次版本；纯修复升修订号。

---

## [2.0.0] — 2026-12-16

大版本升级：后端模块化重构与全面可靠性优化 + Studio 级可访问前端重构。

### 后端优化（零 npm 依赖模块化）

- **模块化拆分**：将原 2535 行单体 `server.js` 拆分为 `lib/` 下 11 个职责单一的模块（`paths`、`config`、`network`、`runner`、`env`、`updater`、`errors`、`formats`、`probe`、`os`、`tasks`），保留全部原有 🔴 核心防踩坑规则
- **修复多处并发与状态 Bug**：
  - 真正解析 `--print after_move:FILEPATH:%(filepath)s`，并与 `[videoId]` 匹配协同，避免高并发时 `findProducedFile()` 误认邻近任务文件
  - 重试退避（风控 30s/75s、403、PO Token 抖动）改回通过队列 `pump()` 调度并登记定时器，严格遵守并发上限且支持退避期间立即取消
  - `/api/retry` 正确保留任务的 `wantThumbnail` 覆盖设置
  - `/api/test-network` 显式传入代理覆盖环境，测试直连时不再受已配置代理环境变量污染
  - 完整接入 `userAgent` 配置到解析与下载全链路
- **性能优化**：
  - `probeProxies()` 支持并发 `CONNECT` 握手验证（`?verify=1`），将多端口代理检测耗时从最长十几秒降至 3.5 秒内，并将真能连通 YouTube 的端口排在最前
  - `getEnv()` 并发合并请求并并行探测 yt-dlp / ffmpeg / PO Token
  - `performYtdlpUpdate()` 增加互斥锁，防止重复点击同时触发多个 `pip install`
  - `/api/probe` 新增 5 分钟结果缓存（支持 `force: true` 强制刷新），并新增 `/api/probe-playlist` 轻量播放列表解析（`--flat-playlist`）与 `/api/health`
- **持久化与校验**：
  - 任务历史异步原子持久化到 `data/tasks.json`（服务重启后保留记录并将未完成任务标记为可重试）
  - 配置保存采用临时文件原子替换 + 字段类型/格式白名单校验；静态文件服务采用 `path.relative()` 严格防路径穿越
  - 新增 Windows 系统保留端口（`EACCES`）自动切换备用端口兜底，避免默认 `8808` 落入 Hyper-V/WinNAT 保留段时启动失败

### 前端重构（Studio 美学与现代 Web 标准）

- **Studio 双栏工作区**：桌面端左栏为链接解析台与画质检视器、右栏为固定随行下载队列（支持全部 / 进行中 / 已完成 / 失败筛选），移动端自动单栏重排（支持 320px 视口）
- **主题与色彩系统**：保留默认 Studio 深色主题 + `#ff3b5c` 强调色，新增深色 / 浅色 / 跟随系统三态切换，适配 `color-scheme`、`light-dark()` 与 Windows 高对比度模式（`forced-colors`）
- **原生现代交互组件**：
  - 设置面板升级为分段式原生 `<dialog>` 模态框（常规与存储 / 画质与封装 / 网络与风控 / 组件与更新），支持 `Esc`、点击遮罩关闭及键盘方向键切换标签
  - 批量下载与全部分辨率确认改用原生 `<dialog>` 确认框替代 `window.confirm()`
  - 新增任务完整日志查看模态框（`/api/task` + 一键复制）、卡片「原始音轨（无损封装）」快捷入口、自定义 `User-Agent` 设置项、文件名模板预设与播放列表批量勾选面板
  - 通知条升级为 Top Layer `[popover="manual"]` 栈式通知（含悬停/聚焦暂停计时与显式关闭，兼容不支持 Popover 的浏览器）
- **可访问性与交互打磨**：采用语义化地标、显式 `<label>` 关联、`:focus-visible` 焦点环、`prefers-reduced-motion` 适配、中文输入法 `isComposing` 安全快捷键与进度条就地增量更新（无闪烁）

### 测试与工程化

- 新增 `tests/backend.test.js`（基于 Node 内置 `node:test`，覆盖配置校验、参数构建、进度与产物识别、错误分类及 HTTP API 集成测试）

---

## [1.0.0] — 2026-11-01

首次公开发布。把此前在本地迭代了约两个月的版本整理成可直接使用的仓库。

### 功能

- **下载**：按解析结果动态列出全部可用分辨率（最高 8K），支持半屏/全屏各档单选、整组批量下载
- **纯音频**：MP3（VBR 最高音质）或原始音轨（不转码）
- **画质策略**：兼容优先（H.264，任何播放器可放）/ 画质优先（AV1、VP9，体积更小）
- **封装与元数据**：MP4 或 MKV；可嵌标题/作者/日期/封面；字幕可下自动生成与人工上传两套
- **封面**：统一转成 jpg（YouTube 现多为 webp，剪映等软件不认），可选嵌入成品
- **队列**：默认 2 路并发，可设 1–6；SSE 实时推送速度、剩余时间、分片进度
- **代理自适应**：留空时代为探测本机常见代理端口，探测方式是发真实 CONNECT 请求校验
  `200 Connection established`，而不是只看端口是否打开
- **cookies**：支持从 Chrome / Edge / Firefox / Brave 读取
- **界面内升级 yt-dlp**：走 pip + 阿里云镜像；版本超过 45 天亮黄标提醒
- **打开位置**：下完直接打开资源管理器并选中该文件（4 级兜底 + 剪贴板兜底）
- **零依赖**：后端只用 Node 内置模块，前端单个 HTML、样式与脚本全内联，不引任何 CDN

### 修复（历次迭代中已解决的关键问题）

- **403 / 取流失败**：不再写死 `player_client`。历史上默认的 `tv,web_safari,mweb` 组合
  在 YouTube 改动后会让「tv 直接不可播」「web_safari/mweb 被降级到无 URL 的 SABR 流」，
  表现为「解析正常、下到 20 MB 突然 403」。移除后同一条视频 1080p60 H.264 全程正常
- **只有 360p**：PO Token 参数不再以「HTTP 探测活着」为前提。原判断在 script 模式下会
  因探测超时而整体丢弃令牌，导致 YouTube 只回 360p 合并流（format 18）
- **挂代理后令牌取不到**：改为本地脚本模式（fork 进程生成令牌，不走网络），绕开
  「代理不转发回环地址」导致的 HTTP 模式失效
- **音轨串台（2026-10-27）**：成品声音变成乌克兰语/阿拉伯语等自动配音。原因是 YouTube
  下发的配音轨与原声轨码率只差 1bps，任何按码率决胜的排序都会选中配音轨。
  修法是把 `lang` 放到排序键的 `acodec`/`br` 之前，并用 `ba[language_preference>0]` 过滤；
  视频侧改用 `bv` 而非 `bv*`（format 18 自带阿拉伯语配音轨）
- **风控（2026-10-16 / 10-21）**：命中 `Sign in to confirm you're not a bot` 时按
  30 秒 / 75 秒退避并切换客户端；同时纠正了排查顺序——先看 yt-dlp 版本是否超过 45 天，
  再怀疑出口 IP，最后才动 cookies
- **升级看起来成功其实没升**：`yt-dlp -U` 对 pip 版无效（打印提示但退出码为 0），
  改为 `python -m pip install --upgrade`
- **桌面快捷方式双击无反应**：早期手写的 .lnk 缺 `LinkTargetIDList` / `LinkInfo`，
  文件里没有任何目标信息。改用进程内 COM（`IShellLinkW` + `IPersistFile`）交给 Windows 写
- **启动弹多个窗口**：script 模式本不需要 4416 的 HTTP 服务，删掉启动器里的 POT 启动块，
  现在整套脚本零 `start`，只留一个前台控制台
- **打开文件夹没反应**：统一走 `cmd /c start "" explorer.exe /select,`，去掉 `windowsHide`
- **图标模糊**：`.ico` 每个尺寸单独按档位绘制，不再由 1024 大图缩放（24px 以下会糊成一团）
- **便携化**：弃用 `runtime/venv`（其 `Scripts/*.exe` 内嵌创建时的绝对路径，换机器即失效），
  改为随包 CPython + `python.exe -m yt_dlp`
- **报错看不懂**：yt-dlp 原始报错后挂一串 issue 链接等于没说，改为「可能原因 + 具体动作」
  的人话提示，原文折叠进可展开区域
- **一点失败就重试三轮**：新增错误分类与 150 秒总预算，坏代理 4 秒报错、无效链接 8.7 秒报错

### 仓库整理（本次公开）

- 新增 `README.md`、`LICENSE`（MIT）、`CHANGELOG.md`
- 新增 `docs/`：技术决策、排障手册、第三方组件与许可
- 新增 `scripts/`：依赖安装、依赖自检、便携包打包
- 新增 `.gitignore` / `.gitattributes` / `.editorconfig` / `config.example.json` / `package.json`
- 二进制、`runtime/`、`config.json`、下载产物全部移出版本库（约 298 MB / 一万余文件）
- **`server.js` 与 `public/index.html` 代码逻辑零改动**——只是整理仓库，不做重构

### 已知限制

- 仅支持 Windows 10/11（启动器是 `.bat`，图标与快捷方式生成依赖 COM）
- 只绑定 `127.0.0.1`，不自带鉴权，不要直接改绑公网地址
- 播放列表默认关闭，需在设置里显式打开
- 依赖 yt-dlp 与 YouTube 的对抗节奏：版本超过 45 天未更新时失败率明显上升
