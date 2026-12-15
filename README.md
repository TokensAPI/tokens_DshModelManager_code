<p align="center">
  <img src="https://raw.githubusercontent.com/liustack/modlens/main/assets/banner.jpg" width="100%" alt="ModLens" />
</p>

<h1 align="center">Tokens DSH Model Manager</h1>

<p align="center"><b>一个 API Key，统一启用 TokensAPI 主模型与视觉模型。</b></p>

<p align="center">🥇 <b>全网最强的 DeepSeek Harness（dsh）视觉插件</b> 🥇</p>

<p align="center">
  <a href="docs/README.en-US.md">English</a> ·
  <a href="docs/troubleshooting.zh-CN.md">故障排查</a> ·
  <a href="skills/modlens/references/configure.zh-CN.md">配置</a> ·
  <a href="docs/output-schema.zh-CN.md">输出契约</a> ·
  <a href="docs/security.zh-CN.md">安全</a> ·
  <a href="https://github.com/liustack/modsearch"><b>🔎 ModSearch（联网搜索）</b></a>
</p>

<p align="center">
  <a href="https://x.com/liustack"><img src="https://img.shields.io/badge/follow-%40liustack-black?style=flat-square&logo=x&logoColor=white" alt="Follow @liustack on X"></a>
  <a href="https://www.npmjs.com/package/@tokens/dsh-model-manager"><img src="https://img.shields.io/npm/v/@tokens/dsh-model-manager?style=flat-square&label=npm&color=cb3837" alt="npm"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/node/v/@tokens/dsh-model-manager?style=flat-square" alt="Node.js"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="License"></a>
  <img src="https://img.shields.io/badge/Not%20backed%20by-Y%20Combinator-FF6600?style=flat-square&logo=ycombinator&logoColor=white" alt="Not backed by Y Combinator">
  <img src="https://img.shields.io/badge/users-unknown-lightgrey?style=flat-square" alt="Users unknown">
</p>

本插件是面向 DSH Desktop 的 TokensAPI 产品层：隐藏 DSH 官方模型入口和通用提供方编辑器，固定接口
`https://tokensapi.ai/v1`。主模型默认 `deepseek-v4.1-flash`（原生看图，不经视觉桥接），
视觉模型默认 `qwen3.8-flash-next`（主模型不能看图时用来读图）；验证 API Key 后，两者都可以在“设置 → 模型”从 TokensAPI
`GET /v1/models` 返回的实时列表中独立选择。Key 由 DSH 凭据服务保存，不会写入仓库、模型配置、
常规状态响应或日志；只有用户明确点击“显示”或“复制”时，设置页才会读取它。

所选模型被 TokensAPI 下线时（拿到的最新模型列表里已没有它），插件自动换回默认模型；默认模型也不在
列表里时换成列表里第一个可用的对话模型。视觉模型与备用线路模型同样处理。换完会同步写回宿主的默认模型，
并在“设置 → 模型”顶部和窗口顶部提示「模型 A 已下线，已切换为 B」。列表拉取失败（网络、5xx、Key 无效）
时不会据此更换任何模型。

应用开着时，TokensAPI 新增或下线的模型也能进入（或移出）输入框的模型下拉，不用重启。插件不做定时轮询，只按需拉取：
列表为空时（启动、登录、换 Key）拉取；设置页的刷新 `?refresh=1` 强制拉取；设置页普通读取时，列表超过 10 分钟
就先用现有列表作答、再在后台刷新；向一个 TokensAPI 已下线的模型发消息失败（`model_not_found`）时，也会拉一次
（每分钟最多一次），这条消息照常报错、不会自动重发，下一条就用替换后的模型。列表有变化才写宿主路由，没变化不写
任何设置；拉取失败保留现有列表。仍在列表里的当前模型不会被换掉；它本身被下线时按上面的规则处理。

TokensAPI 列表里不是对话模型的条目不会加载（设置页下拉、输入框模型菜单、写给内核的模型列表、视觉模型候选
都用同一份过滤后的列表）。先看接口声明：写了 `supported_endpoint_types` 的只留含对话接口的；再按名字分段
（`-`、`_`、`.` 分隔，不区分大小写，不做子串匹配）排除：向量/重排（`embed`、`embedding`、`rerank`、`reranker`）、语音（`asr`、`tts`、`whisper`、
`audio`、`speech`）、图像/视频生成（`dall-e`、`image-gen`、`flux`、`sora`、`seedream`、`seedance`、`wanx`、
`kling`、`t2i`、`t2v`）、审核（`moderation`）、决策模型（`startlux` 开头）。规则集中在 `dsh/index.js` 的
`EXCLUDED_MODEL_RULES`，这些类别任何规则都放不开。

其余对话模型显示哪些，由市场后台「模型管理」决定（T0143）：每次刷新模型列表时，插件带着 TokensAPI Key 请求
`<marketBaseURL>/v1/model-policy`（默认 `https://market.tokensapi.ai`，5 秒超时），按返回的规则显示或隐藏，
同一模型命中多条时精确名优先于前缀、前缀越长越优先。拿不到规则（离线、超时、非 200、格式不对）时沿用本次运行里上一次
有效的规则，一次都没拿到过就用内置默认：隐藏 `gpt-*`、`codex*`、`claude-*`。市场地址可以在插件条目的 `config`
里用 `marketBaseURL` 改（校验方式同接口地址：HTTPS，本机回环可用 HTTP）。已经选中的模型如果被过滤，同样自动换回默认，
提示为「模型 A 在 TokensCowork 中不可用，已切换为 B」。

插件配置 `allowGptModels`（默认 `false`）优先级最高：在 profile 的 `cordis.patch.yml` 里给本插件条目
（`id: tokens-model-manager`）的 `config` 加上 `allowGptModels: true` 并重启，`gpt-*` 一律显示，不管市场规则怎么写。

Desktop 启动时采用 fail-closed 全屏门禁：认证状态未知、没有 Key、旧 Key 尚未验证或状态接口失败时，
聊天主界面不会放行。提交后由插件后端请求 TokensAPI `GET /v1/models` 验证；仅 HTTP 200 才保存
Key 并进入 Desktop，401/403、网络失败和上游错误均保持锁定。

视觉识别内核基于开源项目 [ModLens](https://github.com/liustack/modlens)，保留其 MIT 许可与原作者声明。
下方保留 ModLens 引擎的技术资料，便于维护和理解底层能力；本插件安装后的提供方和模型选择由上述产品层统一管理。

## 功能测试用例

[`test/test_cases.csv`](test/test_cases.csv) 是功能测试用例定义及现有自动化关联的唯一维护入口。
不按优先级过滤，运行当前可安全执行的完整自动化检查：

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

执行 `pnpm test:cases`（`pnpm test:functional` 为别名）会运行 CSV 中所有已关联用例。
执行器校验用例映射；失败、缺失、TODO 或未完成的用例会导致非零退出。

### 真实宿主契约用例

本插件用到的每个宿主接口都有一条对真实宿主真调一次的用例，只有一条命令，只认一个环境变量
`DSH_HOST_ROOT`（staged 宿主的 `dsh-plugin-desktop` 目录）：

```powershell
$env:DSH_HOST_ROOT = 'C:\path\to\.build\desktop\dsh-plugin-desktop'
pnpm check:host
```

没有 `DSH_HOST_ROOT` 时 29 条用例全部报 `NOT EXECUTED`，退出码非 0 —— 没跑过的腿不算通过。
`pnpm test` / `pnpm test:cases` 会把它们单列成未执行，不计通过也不因此变红。
一次跑多个宿主用 `DSH_HOST_ROOTS`（`;` 或 `,` 分隔，仅本地便利）。内存紧，命令内部一次只起一个进程。

接口 ↔ 用例的逐条对照、夹具真实到什么程度、以及已知缺口见
[`docs/host-interfaces.md`](docs/host-interfaces.md)。
视觉排版、真实安装和付费模型识别质量不属于此 CSV 的自动化范围。
可选的只读真实目录检查使用 `TOKENSAPI_TEST_API_KEY` 与 `pnpm test:cases -- --live-api`，报告不会保存 Key。

## 错误提示语言

模型设置错误和图片识别失败提示随宿主的中文/英文设置切换。未配置或不支持的宿主语言回退英文；浏览器未设置文档语言时使用浏览器语言。图片失败缓存不保存译文，重试时读取当前语言。

无法按错误码分类的请求使用当前语言的通用提示，原始诊断保留在错误对象的 `diagnostic` 字段，不直接作为界面文案。历史会话中的错误文本不会随语言切换重新翻译。自动化覆盖输出、切换、回退、失败阻断及超时。用户已确认本次代码验收完成；未另行执行目标图片错误卡片的真实界面切换测试。

## 交流

欢迎随时提[issue](https://github.com/liustack/modlens/issues/new/choose)。也欢迎来 X 上聊：**[@liustack](https://x.com/liustack)**，你用它做了什么、在哪个 harness 上跑、接下来该做什么，新版本也是那边先发。社群正在筹备中。

## 亮点

**🥇 面向 DeepSeek Harness Desktop 的受管模型插件：**从 GitHub 安装后，DSH 只展示 TokensAPI 模型；主模型和视觉模型保留产品默认值，也能在“设置 → 模型”从已认证的模型列表中分别切换。

DeepSeek Harness 粘贴识图有两种玩法。

**① 直接粘贴** 贴进来的图片自主转换成文件路径进输入框（与 OpenCode、Pi 同款交互），`modlens_read_image` 工具接手读图。

**② 切到带 `(modlens vision)` 后缀的模型变体**（选择器有记忆，选一次就行）再粘贴：缩略图直接可见、所见即所得，体验更接近 Codex App。变体由插件自动发现生成：每条承载纯文本 DeepSeek 或 GLM 模型的 provider 路由各得一组包装条目（默认安装下就是 **`DeepSeek-V4-Flash (modlens vision)`** 和 **`DeepSeek-V4-Pro (modlens vision)`**，装了 opencode-go、zai 等额外路由的机器会各自多出一组），两家自己的视觉型号自动排除。走哪条通路由 host 依据真实模型元数据逐个裁决：只有被元数据确认纯文本的模型才会被接管，确认不了的一律不动，视觉模型因此保留原生贴图（[细节](docs/harness-setup.zh-CN.md)）。

**直接粘贴图片识别** 无需先保存成文件再提供路径。

- **全网最轻量。** 不用 hook，不套壳，不跑本地代理进程，不改任何 harness 配置的一行字：在 skill 类 harness 里它就是一个 skill 文件夹，在 dsh 里就是一个插件。卸载等于删个文件夹，你的 agent 立刻回到原样。
- **零配置起手。** 复用 Claude Code、Codex、OpenCode、Pi 已配置，直接复用你本机的其他多模态模型。什么都没有？Antigravity CLI 是免 key 的免费通道，配一个免费 Gemini key 可将识别耗时降至 5 到 10 秒。
- **基于证据而非想象。** 全文转录、按阅读顺序划分的版面区块、实体与关系列表，模型引用的是具体内容。
- **一次安装，多端可用。** Claude Code、Codex、Pi、OpenCode 均经真机验证。

## 安装

**第一步，交给你的 AI。** 把这句话发给它：

> 按 https://github.com/liustack/modlens 的 INSTALL.md 安装并配置 modlens skill，完成后运行体检并把结果告诉我。

安装会先盘点你机器上已有的东西。Claude Code、Codex、OpenCode 或 Pi 里任何一个已有的登录态都可能就够了：modlens 复用前一定先征得你同意，体检报告会说清现状。

**第二步，只在体检两手空空时，才需要你配一个免费引擎。** 推荐免费的 Gemini api key（到 [Google AI Studio](https://aistudio.google.com) 领取，约三分钟，无需信用卡），配上后每次识别 5 到 10 秒。其他平台的免费 openai 兼容 key 也行。想完全免注册就装 Antigravity CLI，然后完成登录：

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash
agy                                                           # 浏览器完成登录后退出
```

安装还会盘点本机其他 harness CLI（Codex、OpenCode、Pi）里可触达的视觉能力，并逐个询问是否允许 modlens 复用。获准的登录态与你自己配的引擎平级入池，每次复用都会在结果里标明花的是谁的额度。

**DeepSeek Harness Desktop 用户不走 skill 流程**，本包就是原生 dsh 插件。在 PowerShell 中运行：

当前包标识：`@tokens/dsh-model-manager@0.2.36`。

```powershell
npx -y @deepseek-ai/dsh plugin --profile desktop add "github:TokensAPI/tokens_DshModelManager_code#main"
```

仓库已经提交可直接运行的视觉 CLI，GitHub 安装不会执行依赖生命周期脚本，也不需要配置构建白名单。安装后重启 Desktop，在“设置 → 模型”填写 TokensAPI API Key。

卸载：

```powershell
npx -y @deepseek-ai/dsh plugin --profile desktop remove @tokens/dsh-model-manager
```

## 用法

装好之后不需要记任何命令。正常聊天，粘贴图片或给出图片路径，提问即可，skill 自动触发：图片交给视觉引擎，答案基于读到的内容返回。

## 视觉引擎：六个内置 provider，四家可复用 CLI，一条故障转移链

ModLens 不绑定任何单一视觉服务。视觉来源一共十个：六个内置 provider（配好任意一个就能用），加四家本机 agent CLI 的登录可以复用。先看内置的：

| Provider          | 需要什么                                                                 | 单次识别耗时 | 适合谁                 |
| :---------------- | :----------------------------------------------------------------------- | :----------- | :--------------------- |
| `gemini-api`      | 免费 Gemini key（[三分钟领取，无需信用卡](https://aistudio.google.com)） | 5-10 秒      | 推荐默认               |
| `openai`          | 任意 OpenAI 兼容端点（key + baseUrl + model）                            | 5-10 秒      | qwen-vl、GLM、自建网关 |
| `anthropic`       | Anthropic API key                                                        | 5-10 秒      | 手上已有 key 的机器    |
| `antigravity-cli` | 免费的 `agy` CLI，浏览器登录一次，无需 key                               | 15-45 秒     | 完全免注册起步         |
| `claude-cli`      | 已登录的 Claude Code                                                     | 20-45 秒     | 复用现有 Claude 订阅   |
| `kimi-cli`        | 已登录的 Kimi Code                                                       | 20-45 秒     | 复用现有 Kimi 订阅，需显式点名 |

不钉死 provider 时，所有配好的引擎组成一条故障转移链：API 快车道先试，agent CLI 兜底，第一个可用结果胜出，`meta.attempts` 记录每次尝试，回退永远不是无声的。

### `openai` 是万能接口，不只是 OpenAI

任何讲 OpenAI chat-completions 协议、支持图片输入的端点都能直接插上，这基本覆盖了视觉模型的大半个世界：

```bash
modlens config set openai.baseUrl https://dashscope.aliyuncs.com/compatible-mode/v1   # qwen-vl
modlens config set openai.apiKey  <key>
modlens config set openai.model   qwen3-vl-plus
```

同样三个键，换成 GLM 开放平台、SiliconFlow、OpenRouter、自建 vLLM/Ollama 或你自己的网关都一样。你常用的视觉模型只要有 OpenAI 兼容 API，ModLens 就能驱动它。

### 复用你机器上已有的东西

还有两处现成的视觉能力，一个新 key 都不用配，每家都在你明确同意后才启用：

- **你正在对话的这个 harness 本身。**在登录了订阅的 Claude Code 里用？`claude-cli` 开箱即可借它读图。装进哪个 harness，安装流程就会问哪个 harness 的授权。
- **机器上其他的 agent CLI。**`modlens doctor` 会逐个发现，你按家授权，它们与你自己的 key 平级入链，不插队。每次复用都在 `meta.warnings` 里标明花的是谁的额度，绝不无声扣费：

| 复用来源 | 需要什么                       | 授权命令                         | 走哪条道                                               |
| :------- | :----------------------------- | :------------------------------- | :----------------------------------------------------- |
| Codex    | 已登录且有视觉模型的 Codex CLI | `config set reuse.codex true`    | agent 通道，15-45 秒                                   |
| OpenCode | OpenCode 里配好的视觉模型      | `config set reuse.opencode true` | agent 通道，15-45 秒                                   |
| Pi       | Pi 持有的模型凭据              | `config set reuse.pi true`       | API key 直接升级到 5-10 秒的快车道，OAuth 驱动 Pi 本体 |
| Grok     | 已登录的 Grok CLI（SuperGrok） | `config set reuse.grok true`     | agent 通道，15-45 秒                                   |

### 选择与路由

两个旋钮：`modlens config set provider <name>` 表达偏好（链继续兜底），`-p <name>` 钉死单个不回退。代理环境设 `HTTPS_PROXY` 或 `modlens config set proxy <url>`，API provider 自动走代理。细节见 [CLI 手册](docs/cli.zh-CN.md)（默认模型与参数）、[配置手册](skills/modlens/references/configure.zh-CN.md)（全部配置键）、[安全说明](docs/security.zh-CN.md)（远程 URL 由谁抓取）。

## 实测

以下均为原样记录，驱动的都是纯文本的 DeepSeek-V4-Flash。

最新的一条放最前：在 DeepSeek Harness 里选 `DeepSeek-V4-Flash (modlens vision)` 变体直接粘贴截图。粘贴保留原生缩略图，轨迹里可见图片抵达时「已由 modlens 视觉桥转写」，回答逐个元素还原了界面。

![在 DeepSeek Harness 中直接粘贴图片，经 modlens 视觉插件读取](https://raw.githubusercontent.com/liustack/modlens/main/assets/demo-dsh-paste.jpg)

Codex 桌面 App 中识别一张推文截图。作者、配文、照片内容（连两人的穿着都在内）、发帖时间和全部互动数据（540 万浏览、1.6K 回复、5.7K 转发、11.6 万点赞）逐项读出。

![纯文本 DeepSeek 通过 ModLens 读出推文截图的全部细节](https://raw.githubusercontent.com/liustack/modlens/main/assets/demo-codex-app.jpg)

一次粘贴三张图。模型逐张读取，认出三张同属一个视觉家族，并分别描述每张插画的内容和风格。

![一次粘贴三张图，逐张读取](https://raw.githubusercontent.com/liustack/modlens/main/assets/demo-codex-batch.jpg)

压力测试：128 个模型的对比散点图。双轴定义、对数刻度、按厂商的配色、高亮区域，以及虚线标注的每一个 DeepSeek 型号全部识别。密集图表是视觉方案最容易出错的场景。

![128 个模型的散点图完整读出：双轴、对数刻度与高亮区域](https://raw.githubusercontent.com/liustack/modlens/main/assets/demo-codex-chart.jpg)

粘贴链路的端到端记录：接入 DeepSeek 的 Claude Code 终端里，粘贴的图片以路径而非像素到达，skill 自动触发，guard 确认当前模型确实没有视觉后才开读，PPT 封面幻灯的标题、版式、背景逐项读出，连文件名被截断这个不确定点都如实说明。

![接入 DeepSeek 的 Claude Code 会话中 skill 自动触发并读出粘贴的幻灯片](https://raw.githubusercontent.com/liustack/modlens/main/assets/demo-claude-paste-recovery.jpg)

## 文档

| 文档                                                     | 适用场景                                   |
| :------------------------------------------------------- | :----------------------------------------- |
| [安装手册](INSTALL.md)                                   | 一步步安装 skill（为 agent 编写）          |
| [CLI 手册](docs/cli.zh-CN.md)                            | skill 所驱动的 CLI：参数、配置与体检       |
| [故障排查](docs/troubleshooting.zh-CN.md)                | 命令报错，查成因和解法                     |
| [配置手册](skills/modlens/references/configure.zh-CN.md) | 配置 key、切换 provider、排查配置          |
| [输出契约](docs/output-schema.zh-CN.md)                  | 解析 JSON 或构建下游工具                   |
| [宿主接入](docs/harness-setup.zh-CN.md)                  | 在 Codex、Claude Code、Pi、OpenCode 中配置 |
| [安全说明](docs/security.zh-CN.md)                       | 恢复文件的权限、图片内容作为不可信输入     |
| [更新日志](CHANGELOG.md)                                 | 查询版本变更                               |

## 参与方式

本仓库不接受 PR。项目由作者独立维护，所有代码经作者本人审阅，这是它可靠性的前提。两种有效的参与方式：

- **[提交 issue](https://github.com/liustack/modlens/issues)。** bug、建议、难以理解的报错或文档都欢迎。issue 会被认真阅读，并影响后续开发方向。
- **Fork。** MIT 协议下你的副本完全归你，修改和发布不受限制。

## 插入一条硬广

关注微信公众号「liustack」：AI 创业机会、独立开发见解、AI 实战与工具，第一时间推送。微信扫码，或搜一搜「liustack」：

<p align="center">
  <img src="https://raw.githubusercontent.com/liustack/modlens/main/assets/wechat-qrcode.png" width="420" alt="微信公众号 liustack" />
</p>

⭐ 如果它对你有用，请给 [ModLens](https://github.com/liustack/modlens) 一个 star，这是其他开发者找到它的方式。

## 重要生态伙伴

DeepSeek Harness 生态里最值得推荐的项目。

- 🖥️ **[DeepSeek Harness Desktop](https://github.com/anywhere-labs/deepseek-harness-desktop)** — 为 DeepSeek Harness 生态打造的现代化桌面端。不用配置 Node.js，也不用敲命令，就能启动和管理本机的 Harness 服务。后续还会支持插件市场、移动端远程控制和 IM Channels。[官网](https://www.dshdesktop.cn)
  A desktop front end for DeepSeek Harness. Start and manage the Harness service on your own machine without installing Node.js or running a command. A plugin market, remote control from a phone, and IM channels are on its roadmap. [Site](https://www.dshdesktop.cn)
- 🛒 **[dsh-market](https://github.com/dsh-market/dsh-market)** — DeepSeek Harness 的可视化插件市场。设置页里直接逛社区全部 800+ 插件：分类筛选、截图预览、一键安装与更新、主题即点即换，装完多数免重启。
  The plugin market inside DeepSeek Harness. Browse 800+ community plugins with category filters and screenshot previews, one-click install and update, and live theme switching. Most need no restart.

## Star History

<a href="https://www.star-history.com/?repos=liustack%2Fmodlens&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=liustack/modlens&type=date&theme=dark&legend=top-left&sealed_token=oQQAwrPffo9WRUsM6P4RnEu4ZdRART3ChPwIkavGtAfrMycGmLYdjuM2uJ4gjnoIyaF_MDwhOBkJlzmS8pT_W9IRDlsCqLafe7gwvw7Vcnr5MRTkczOasg" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=liustack/modlens&type=date&legend=top-left&sealed_token=oQQAwrPffo9WRUsM6P4RnEu4ZdRART3ChPwIkavGtAfrMycGmLYdjuM2uJ4gjnoIyaF_MDwhOBkJlzmS8pT_W9IRDlsCqLafe7gwvw7Vcnr5MRTkczOasg" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=liustack/modlens&type=date&legend=top-left&sealed_token=oQQAwrPffo9WRUsM6P4RnEu4ZdRART3ChPwIkavGtAfrMycGmLYdjuM2uJ4gjnoIyaF_MDwhOBkJlzmS8pT_W9IRDlsCqLafe7gwvw7Vcnr5MRTkczOasg" />
 </picture>
</a>

## 免责声明

本项目依下方 MIT 协议按现状提供。作者不对任何特定用途（含商业使用）提供保证或背书。上游引擎（Antigravity CLI，Gemini、OpenAI、Anthropic 的 API，以及任何 OpenAI 兼容端点）的使用受各自条款和额度约束，由使用者负责。

## License

MIT
