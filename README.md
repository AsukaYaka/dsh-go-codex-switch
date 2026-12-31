# dsh-go-codex-switch

> **适用范围声明（重要）**
> - **仅支持 [dsh-go](https://github.com/ccch1mneyyy/dsh-Go)**（基于 DSH Go 手机 App 原生界面协议 `ctx.dshGo` / `dshGo` 清单绘制胶囊、状态条与面板）。不适用于 DSH Web 网页版、桌面版或 Claude Code 的界面。
> - **仅适用于 Codex CLI**（读写 `~/.codex/config.toml`、`~/.codex/providers/*.toml` 并重启 `codex app-server`）。不适用于 Claude Code、Gemini CLI 或其他 Agent 的配置管理。

在 DSH Go 手机原生界面中**一键切换 Codex CLI 的 API Key 档位、模型、默认上下文窗口，并检测/升级 Codex CLI 版本**。切换会尝试重连后端。已有会话可能仍使用原模型，建议新建对话验证。

## ✨ 功能特性

1. **输入框上方实时状态条**：显示当前生效的 `渠道 · 模型`（如 `工作·GPT-6.1-sol`）。
2. **快速切换（默认首页 · 按渠道分组 · 实时拉取模型）**
   - 默认打开「模型」页，顶部显示当前模型、档位与已保存的上下文设置。搜索支持用空格组合模型名、档位 ID、显示名称和渠道。
   - **按 API Key 实时获取模型**：自动调用该 Key 的 `GET <base_url>/models` 接口拉取实际可用模型（自动缓存到本机 `.models-cache.json`），避免写死 `models` 漏掉渠道新增模型。面板每 25 秒检查一次，成功后 30 秒、失败后 60 秒再尝试自动刷新。也可点「刷新」立即更新。列表支持翻页。
   - **按渠道分组排序**：列表按渠道名称分组归类展示；每个档位的 `channel` 字段（或面板「渠道名称」输入框）可自定义归类名称。每个渠道只有一个档位时，模型卡片、列表分组和档位页只显示渠道名。同一渠道有多个档位时，才附加档位别名或 ID。
   - 一 Key 一档：同一站点有多把不同 Key（例如「6.1sol 专用 Key」和「普通 Key」）时，可分别建为独立档位，互切时只保留当前这一把 Key（切换时仅使用当前这一把 Key，不做多密钥轮询）。
   - 点击条目更新 `~/.codex/config.toml` 的顶层模型字段和 `[model_providers.OpenAI]` 节，保留上下文、权限策略、其他服务商和 DSH 渠道列表。原有的 `OpenAI` 节会被替换，切换前请确认档位包含所需请求头。
   - **安全删除**：支持将不用的档位移入回收站（`~/.codex/providers/.trash/`），二次确认、可恢复；删除当前档位不会断开当前对话。
3. **粘贴识别与自由编辑**
   - 直接把 `config.toml` 原文粘贴进面板，点「识别配置」即可自动解析 `base_url`、`model`、`experimental_bearer_token` 和 `http_headers`。粘贴的 `env_key` 只提示变量名，需自行填入 Key。「载入当前」可读取本机配置指定的环境变量。
   - 识别后所有字段（档位 ID、显示名、Base URL、Key、默认模型、可用模型列表、备注）均可直接在面板修改后保存。
   - 自动附带官方 Codex 客户端请求头（`originator`、`User-Agent` 动态匹配本机 Codex 版本），避免第三方网关因缺少客户端标识返回 403。
4. **默认上下文窗口设置**
   - 支持一键预设（默认 / 256K / 400K）或自定义 `model_context_window` 与 `model_auto_compact_token_limit`。
   - 留空保存即恢复默认；**内置超过 400K 的护栏拦截**（部分上游分组实际承载较小，盲目拉满会触发 429）。
5. **Codex 版本检测与一键升级**
   - 一键查询 npm 官方源（超时自动 fallback 国内镜像）的最新版本，有新版时提供一键 `npm install -g @openai/codex@latest` 升级。
6. **隐私与凭证安全**
   - 插件包本身**不含任何 API Key 或凭据**，所有 Key 由使用者自己填入或本机读取，存放在本机 `~/.codex/providers/`（权限 `0600`）。
   - 面板列表只显示 Key 的首尾打码摘要（如 `sk-65b…a196`），不在界面上明文列出完整密钥。

## 📥 安装

> 前置条件：你的环境是 **dsh-go**（手机 App 本机引擎或带有 dsh-go 桥接的兼容环境），且已在该环境安装好 **Codex CLI**（`codex` 命令可用）。

方式一，下载 [GitHub Release](https://github.com/AsukaYaka/dsh-go-codex-switch/releases) 中的安装包，在下载目录执行以下命令。四页布局从 v1.2.0 开始提供。

```sh
dsh plugin --profile web add ./dsh-go-codex-switch-1.2.0.tgz
```

方式二：通过 GitHub 仓库安装（在引擎所在的终端执行）：
```sh
dsh plugin --profile web add github:AsukaYaka/dsh-go-codex-switch
```

方式三：克隆到 `$DSH_HOME/dsh-go/plugins/` 下用本地路径安装（官方推荐目录，重置引擎时保留）：
```sh
mkdir -p "${DSH_HOME:-$HOME/.dsh}/dsh-go/plugins"
git clone https://github.com/AsukaYaka/dsh-go-codex-switch.git "${DSH_HOME:-$HOME/.dsh}/dsh-go/plugins/dsh-go-codex-switch"
dsh plugin --profile web add "${DSH_HOME:-$HOME/.dsh}/dsh-go/plugins/dsh-go-codex-switch"
```

安装完成后，到 App 的「引擎」页**重启一次引擎**加载插件。之后在任意对话输入框上方即可看到模型状态条和「切模型」胶囊（插件已声明 `backends: ["*"]`，在 Codex 后端和默认 `dsh` 后端会话中均显示）。

## 🚀 使用指南

### 1. 配置你的 Key 档位文件
档位存放在 `~/.codex/providers/<档位id>.toml`（插件列表与命令行 `codex-switch` 可共用）。格式：

```toml
label = "6.1sol专用Key"
note = "仅限 gpt-6.1-sol"
base_url = "https://api.example.com/v1"
api_key = "sk-在这里填你的Key"
default_model = "gpt-6.1-sol"
models = []  # 优先使用接口返回值，未获取时使用默认模型和手填列表
extra_headers = {}
```

Base URL 请填写 HTTPS 接口根地址，不含账号、查询参数或片段。不同 Key 使用不同的档位 ID，手动指定已有 ID 会备份后覆盖。导入时，自动生成的 ID 会避开已有文件，包括无法解析的档位。若其他面板在导入后改动了同一档位，保存时会提示重新载入或更换 ID。

也可以不写这个文件，直接进面板**「添加」**页粘贴 `config.toml` 原文，点「识别配置」，确认字段后保存。

### 2. 面板页签说明

- **模型**　点选模型即可切换。输入「工作 mini」可筛选同时匹配两个关键词的结果。「刷新」会重新请求模型列表。
- **档位**　查看本机档位和打码密钥。点「移除」后在原位确认或取消，确认后文件移入 `.trash`。「重读本地」只读取本机文件。
- **添加**　可粘贴 TOML、载入当前配置或手动填写。「载入当前」匹配到已有档位时，表单保留该档位的默认模型和备用列表。临时切换的模型显示在「模型」页。展开「名称、分组与备用模型」可编辑可选项。点「保存并切换」或「仅保存」完成操作。
- **设置**　选择自动、256K、400K 或填写自定义值，点「保存并重连」生效。下方可以检查和升级 Codex CLI。

### 3. 切换后为什么没有立即换模型？
正在进行的旧对话内部缓存了创建会话时的连接参数。切换成功后建议**新建一个 Codex 对话**使用；切换时面板会自动触发后端重连，界面显示「Codex 进程退出，正在重连…」属于正常现象，2–3 秒即恢复。

## ⚠️ 注意事项与免责声明

- 本插件面向 Codex CLI 用户自行管理本机配置，与 OpenAI 官方无关，与任何第三方 API 服务方无关，也不由其赞助或运营。
- 请遵守你所使用的模型服务方（API 提供商）的使用规则。不要利用本插件做同一客户端内的多密钥自动并发轮询或跨协议转换，以免被服务方封禁。
- 插件修改配置前都会在同目录生成 `.bak-<时间戳>` 备份文件，删除档位也会备份到 `.trash` 目录，可随时手动恢复。
- 配置、档位和备份可能含明文密钥，请勿分享。使用 `model_providers = { ... }` 顶层行内表的配置需先改为独立节再切换。
- 详细的安全审计记录见 [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md)。

## 📄 License

[MIT](LICENSE)
