# dsh-go-codex-switch

> **适用范围声明（重要）**
> - **仅支持 [dsh-go](https://github.com/ccch1mneyyy/dsh-Go)**（基于 DSH Go 手机 App 原生界面协议 `ctx.dshGo` / `dshGo` 清单绘制胶囊、状态条与面板）。不适用于 DSH Web 网页版、桌面版或 Claude Code 的界面。
> - **仅适用于 Codex CLI**（读写 `~/.codex/config.toml`、`~/.codex/providers/*.toml` 并重启 `codex app-server`）。不适用于 Claude Code、Gemini CLI 或其他 Agent 的配置管理。

在 DSH Go 手机原生界面中**一键切换 Codex CLI 的 API Key 档位、模型、默认上下文窗口，并检测/升级 Codex CLI 版本**。切换会自动同步当前已开对话的渠道与模型并重连后端（保留对话历史），无需手动新建对话。

从 v1.3.0 开始，在「设置 → Codex 通道切换插件」点「检查插件更新」，即可比较已安装版本与 GitHub 最新正式版。点「打开发行页」查看更新说明和下载插件。检查仅在手动点击时联网，不会安装软件或发送档位配置。

## 📥 安装与更新

**推荐下载 [GitHub Release 的 .tgz 安装包](https://github.com/AsukaYaka/dsh-go-codex-switch/releases/latest)**，安装包已内置 `smol-toml`，无需另装该依赖。请在 **Assets** 中选择文件名以 `.tgz` 结尾的附件。`.sha256` 是校验文件，`Source code (zip)` 和 `Source code (tar.gz)` 是源码压缩包。

1. 确认 DSH Go 引擎所在环境已安装 Codex CLI，可运行 `codex` 命令。
2. 下载 [dsh-go-codex-switch-1.4.0.tgz](https://github.com/AsukaYaka/dsh-go-codex-switch/releases/download/v1.3.0/dsh-go-codex-switch-1.4.0.tgz)，无需解压。在引擎终端进入下载目录，执行以下命令。更新时请替换为实际下载的文件名。

   ```sh
   dsh plugin --profile web add ./dsh-go-codex-switch-1.4.0.tgz
   ```

3. 在 App 的「引擎」页重启引擎，打开对话，确认输入框上方出现「切模型」。

**遇到 `Cannot find package 'smol-toml'`？** 从仓库或源码目录直接加载时，运行环境可能没有安装依赖。请按上面的步骤改用 Release 安装包并重启引擎。无需删除已有档位和凭据。

<details>
<summary>开发者选项 · 从源码目录加载</summary>

Git 仓库和 GitHub 自动生成的源码压缩包不包含 `node_modules`。请在引擎所在环境中先安装锁定的依赖，再添加本地目录。已有克隆时从进入项目目录开始执行。

```sh
mkdir -p "${DSH_HOME:-$HOME/.dsh}/dsh-go/plugins"
git clone https://github.com/AsukaYaka/dsh-go-codex-switch.git "${DSH_HOME:-$HOME/.dsh}/dsh-go/plugins/dsh-go-codex-switch"
cd "${DSH_HOME:-$HOME/.dsh}/dsh-go/plugins/dsh-go-codex-switch" &&
npm ci --ignore-scripts && dsh plugin --profile web add "$PWD"
```

安装后重启引擎。更新源码后如果锁文件发生变化，请重新执行 `npm ci --ignore-scripts`。

</details>

## ✨ 功能特性

0. **已开对话自动切换（无需新建会话）**：在对话中点选新模型时，插件会依次同步宿主内存中的会话模型、更新 `config.toml` 的 provider 表、写入本机 `state_5.sqlite` 中该线程的模型与服务商绑定并重连 `codex app-server`。重连后会话保留完整历史并使用新渠道与新模型；若从非对话页打开面板（无法确定具体会话），自动降级为常规配置切换。

1. **输入框上方实时状态条**：显示当前生效的 `渠道 · 模型`（如 `工作·GPT-6.1-sol`）。
2. **快速切换（默认首页 · 按渠道分组 · 实时拉取模型）**
   - 默认打开「模型」页，顶部显示当前模型、档位与已保存的上下文设置。搜索支持用空格组合模型名、档位 ID、显示名称和渠道。
   - **按 API Key 实时获取模型**：自动调用该 Key 的 `GET <base_url>/models` 接口拉取实际可用模型（自动缓存到本机 `.models-cache.json`），避免写死 `models` 漏掉渠道新增模型。面板每 25 秒检查一次，成功后 30 秒、失败后 60 秒再尝试自动刷新。也可点「刷新」立即更新。列表支持翻页。修改备注或别名会保留上次成功列表。接口失败时会标注列表来源。更换密钥、接口地址或自定义请求头后重新获取。
   - **按渠道分组排序**：列表按渠道名称分组归类展示；每个档位的 `channel` 字段（或面板「渠道名称」输入框）可自定义归类名称。每个渠道只有一个档位时，模型卡片、列表分组和档位页只显示渠道名。同一渠道有多个档位时，才附加档位别名或 ID。
   - 一 Key 一档：同一站点有多把不同 Key（例如「6.1sol 专用 Key」和「普通 Key」）时，可分别建为独立档位，互切时只保留当前这一把 Key（切换时仅使用当前这一把 Key，不做多密钥轮询）。
   - 切换时保留已有的服务商和子表。匹配的环境变量认证可继续使用，其他档位使用插件独立的服务商。若 DSH 已为 Codex 启用渠道，需先在 DSH 中解除绑定。插件不会清空渠道列表。
   - **安全删除**：支持将不用的档位移入回收站（`~/.codex/providers/.trash/`），二次确认、可恢复；删除当前档位不会断开当前对话。
3. **粘贴识别与自由编辑**
   - 直接把 `config.toml` 原文粘贴进面板，点「识别配置」即可自动解析 `base_url`、`model`、`experimental_bearer_token` 和 `http_headers`。粘贴的 `env_key` 只提示变量名，需自行填入 Key。「载入当前」可读取本机配置指定的环境变量。
   - 识别后所有字段（档位 ID、显示名、Base URL、Key、默认模型、可用模型列表、备注）均可直接在面板修改后保存。
   - 同一接口下，修改导入时建议的 ID 会保留粘贴内容里明确填写的请求头。要清除自定义头，请重新导入带有 `http_headers = {}` 的配置。换地址后须重新填 Key，不沿用旧接口的请求头。
   - 自动附带官方 Codex 客户端请求头（`originator`、`User-Agent` 动态匹配本机 Codex 版本），避免第三方网关因缺少客户端标识返回 403。
4. **默认上下文窗口设置**
   - 支持一键预设（默认 / 256K / 400K）或自定义 `model_context_window` 与 `model_auto_compact_token_limit`。
   - 留空保存即恢复默认；**内置超过 400K 的护栏拦截**（部分上游分组实际承载较小，盲目拉满会触发 429）。
5. **Codex 版本检测与一键升级**
   - 一键查询 npm 官方源（超时自动 fallback 国内镜像）的最新版本，有新版时提供一键 `npm install -g @openai/codex@latest` 升级。
6. **隐私与凭证安全**
   - 新保存的 API Key 在本机加密，档位使用 `key_ref`，Codex 通过 `auth.command` 读取凭据。需使用支持此设置的 Codex CLI，已验证 0.180.0。只读取旧版 `api_key` 的工具不兼容。
   - 面板列表只显示 Key 的首尾打码摘要（如 `sk-65b…a196`），不在界面上明文列出完整密钥。

## 🚀 使用指南

插件优先使用引擎设置的 `CODEX_HOME` 和 `DSH_HOME`，未设置时分别使用 `~/.codex` 和 `~/.dsh`。

### 1. 配置你的 Key 档位文件
建议在「添加」页填写档位，或粘贴配置后点「识别配置」。档位存放在 `~/.codex/providers/<档位id>.toml`。旧版含 `api_key` 的档位仍可读取，重新保存后改用本机加密引用。载入当前档位时密钥不回显，原 ID 和地址不变时可留空沿用。新建档位或更改地址时请填写相应密钥。

请保留 `~/.local/share/dsh-go-codex-switch/` 内的取凭据助手、密文和 `master.key`。同一系统用户仍能解密。卸载插件不会删除该目录，删除会影响现有配置和备份的恢复。

Base URL 请填写 HTTPS 接口根地址，不含账号、查询参数或片段。不同 Key 使用不同的档位 ID，手填 ID 不能覆盖已有档位，请先载入或导入匹配的配置。导入时，自动生成的 ID 会避开已有文件，包括无法解析的档位。若其他面板在导入后改动了同一档位，保存时会提示重新载入或更换 ID。

### 2. 面板页签说明

- **模型**　点选模型即可切换。输入「工作 mini」可筛选同时匹配两个关键词的结果。「刷新」会重新请求模型列表。
- **档位**　查看本机档位和打码密钥。点「移除」后在原位确认或取消，确认后文件移入 `.trash`。「重读本地」只读取本机文件。
- **添加**　可粘贴 TOML、载入当前配置或手动填写。「载入当前」匹配到已有档位时，表单保留该档位的默认模型和备用列表。临时切换的模型显示在「模型」页。展开「名称、分组与备用模型」可编辑可选项。点「保存并切换」或「仅保存」完成操作。
- **设置**　选择自动、256K、400K 或填写自定义值，点「保存并重连」生效。下方分别提供 Codex CLI 升级、插件更新检查和凭据清理。

### 3. 切换后为什么没有立即换模型？
已有会话可能缓存旧连接。插件仅尝试重连当前宿主唯一匹配的 Codex 子进程。若提示无法自动重连，请新建对话或重启引擎。

如果看到「DSH 偏好未同步」，表示 Codex 配置和 DSH 的模型选择不一致。请检查 `$DSH_HOME/dsh-go/agents/backends/codex/prefs.json` 的格式与写权限，再点选一次相同模型。插件会重试同步，保留其他偏好，不重复改写 Codex 配置。

### 4. 清理未引用凭据

在「设置 → 凭据清理」中先点「检查未引用凭据」。只检查保存至少 7 天的密文，核对默认与当前 Codex 目录中的配置、档位、同目录备份和档位回收站。确认时会重新检查，预览 60 秒内有效。读取或解析失败时会停止。

**永久删除无法撤销。** 其他 Codex 目录、已移出的备份和离线设备不在检查范围内。需要用它们恢复时请取消清理，保留完整凭据目录。

## ⚠️ 注意事项与免责声明

- 本插件面向 Codex CLI 用户自行管理本机配置，与 OpenAI 官方无关，与任何第三方 API 服务方无关，也不由其赞助或运营。
- 请遵守你所使用的模型服务方（API 提供商）的使用规则。不要利用本插件做同一客户端内的多密钥自动并发轮询或跨协议转换，以免被服务方封禁。
- 插件修改配置前都会在同目录生成 `.bak-<时间戳>` 备份文件，删除档位也会备份到 `.trash` 目录，可随时手动恢复。
- 请勿分享旧配置、历史备份、回收站和自定义请求头，它们可能包含明文凭据。顶层 `model_providers` 行内表会展开成点键。
- 详细的安全审计记录见 [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md)。

## 📄 License

[MIT](LICENSE)
