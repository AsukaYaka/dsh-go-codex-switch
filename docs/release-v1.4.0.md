## v1.4.0 更新内容

- **已开对话直接切换渠道与模型**：点选新档位/模型时，插件会同步当前对话在宿主内存与 `state_5.sqlite` 中的模型及服务商标识，并重连后端进程，旧对话保留历史即可直接使用新渠道；不再必须新建对话。
- 适用范围不变：**仅支持 dsh-go，仅适用于 Codex CLI**。
- 安装方式：推荐下载本 Release 附带的 `dsh-go-codex-switch-1.4.0.tgz`（已内含 `smol-toml` 运行时依赖）执行 `dsh plugin --profile web add ./dsh-go-codex-switch-1.4.0.tgz`，并在 App「引擎」页重启一次引擎。
