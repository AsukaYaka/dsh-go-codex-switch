## 安装或升级

**推荐直接下载 [dsh-go-codex-switch-1.3.0.tgz](https://github.com/AsukaYaka/dsh-go-codex-switch/releases/download/v1.3.0/dsh-go-codex-switch-1.3.0.tgz)**。安装包已内置 `smol-toml`，无需解压。GitHub 自动生成的 Source code 压缩包不含依赖。若遇到 `Cannot find package 'smol-toml'`，请改用这个 `.tgz` 安装包。

在引擎终端进入下载目录，执行以下命令，然后到 App「引擎」页重启引擎。

~~~sh
dsh plugin --profile web add ./dsh-go-codex-switch-1.3.0.tgz
~~~

升级时请保留原有配置和 `~/.local/share/dsh-go-codex-switch/` 凭据目录。

## 新增

在「设置 → Codex 通道切换插件」中点击「检查插件更新」，即可比较当前版本和 GitHub 最新正式版。点击「打开发行页」查看说明、下载安装包。检查不会自动安装，也不会发送档位或密钥。

## 修复与改进

- 切换前校验 TOML 并保留其他配置，修复行内点键导致的服务商重名。
- 按有效请求头识别档位，修改导入 ID 时保留明确填写的请求头。更换接口地址需重填密钥。
- DSH 偏好同步失败时提示原因，再次点选相同模型即可重试。
- 支持自定义 CODEX_HOME 和 DSH_HOME。旧档位切换可复用凭据，设置页支持检查与手动清理未引用的旧密文。外部备份仍需使用时请取消清理。
