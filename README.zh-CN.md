# Token Pulse

[English](README.md)

Token Pulse 在 OpenCode 侧栏显示会话 token 用量、缓存命中率、费用、任务耗时，以及已接入供应商的额度。

![OpenCode 侧栏中的 Token Pulse 概览](docs/images/overall.jpg)

需要 **OpenCode V2，2.0.27 或更高版本**。

## 功能

- 查看当前会话及子 agent 的用量。
- 实时跟踪后台任务耗时，重启后保留已记录的统计。
- 浏览响应历史和会话树详情。

## 安装

安装工具需要 `PATH` 中有 Bun 1.3.14 或更高版本，以及支持 `opencode plugin add` 和
`opencode plugin update` 的 OpenCode CLI。使用 `npx` 还需要 npm。

**推荐使用 `bun x`**

```sh
# 安装
bun x @komeijireimu/tokpulse-cli@latest setup

# 更新已安装的插件
bun x @komeijireimu/tokpulse-cli@latest update
```

**也可以使用 `npx`**

```sh
# 安装
npx @komeijireimu/tokpulse-cli@latest setup

# 更新已安装的插件
npx @komeijireimu/tokpulse-cli@latest update
```

`setup` 会将 `@komeijireimu/tokpulse@latest` 加入 OpenCode 全局配置；已有条目时，会保留
原条目及其选项。`update` 只在配置的版本范围内更新；固定版本保持不变。要让已有条目
跟踪 npm 上的最新版，将其中的包设为 `@komeijireimu/tokpulse@latest`。

### 手动配置

在 `opencode.json` 或 `opencode.jsonc` 的 `plugins` 中加入 npm 包名：

```json
{
  "plugins": ["@komeijireimu/tokpulse@latest"]
}
```

要在所有项目中启用，编辑 `~/.config/opencode/opencode.json`；只在单个项目中启用，
就把配置写在该项目下。已有 `plugins` 列表时，把 Token Pulse 追加到列表中。

打开或重新加载 OpenCode。OpenCode 会安装该包，同时启用统计采集和 **Token Pulse** 侧栏。

### 从源码构建

```sh
git clone https://github.com/KomeijiReimu/tokpulse.git
cd tokpulse
bun install --frozen-lockfile
bun run build
```

在 `plugins` 中用构建产物的绝对路径替换 npm 包名，例如 `/absolute/path/to/tokpulse/dist`。

## 使用

展开 **Token Pulse**，可分别查看当前会话自身和子孙会话的用量。

| 视图 | 命令 | 默认快捷键 |
| --- | --- | --- |
| 响应历史 | `/tps` | `Ctrl+Shift+T` |
| 会话及子 agent 详情 | `/tps-details` | `Ctrl+Shift+Y` |
| Token Pulse Quota 额度面板 | `/tps-quota` | — |

也可从命令面板选择 **Token Pulse details** 打开详情。选择一个 agent 查看其用量，
或查看整棵会话树的汇总。按 `Esc` 或 `Ctrl+C` 关闭。

<details>
<summary>预览会话详情面板</summary>

![会话汇总和各子 agent 的用量明细](docs/images/details.jpg)

</details>

### 供应商额度

折叠时，已接入供应商的额度显示在 `time` 下方。展开 Token Pulse 后，各账号的余额和重置时间位于子 agent 列表之后。输入 `/tps-quota` 打开 **Token Pulse Quota** 面板，可查看全部读数或手动刷新。侧栏和面板共用查询结果；刷新失败时，已有读数会标出上次成功更新的时间。

额度条的实心部分表示该窗口的**剩余额度**，旁边显示剩余百分比。只提供余额的来源按原币种显示，本机用量推算的结果标为估算。

要查看 OpenAI 订阅额度，请在 `/connect` 中使用 Codex 浏览器或设备码登录。普通 OpenAI API key 和新版 **Sign in with ChatGPT** 登录无法查询 Codex 额度。使用 **Sign in with ChatGPT** 时，这条提示只在 `/tps-quota` 面板中显示。

Token Pulse 内置 23 个额度来源，适配自 [OpenCode Quota](https://github.com/slkiser/opencode-quota/tree/v6.3.0)（[MIT 许可证](vendor/quota/LICENSE)）。侧栏或额度面板打开时，插件会识别已连接的账号和支持的 API key 环境变量。在插件选项里设置 `"quota": false` 可关闭额度查询；设置 `"quota": {"disabledProviders": ["deepseek"]}` 可跳过指定来源。

<details>
<summary>启用 CLI、控制台、本地估算或自定义来源</summary>

把来源 ID 加入 `options.quota.providers`，并在启动 OpenCode 的环境中配置对应输入：

| 来源 ID | 配置 |
| --- | --- |
| `anthropic`（Claude CLI）、`alibaba-coding-plan`、`alibaba-token-plan` | 在 `TOKPULSE_QUOTA_CLAUDE_PATH` 或 `TOKPULSE_QUOTA_BL_PATH` 中填写对应 CLI 的绝对路径。 |
| `anthropic-api`、`xiaomi` | 分别在 `ANTHROPIC_CONSOLE_COOKIE`、`MIMO_USAGE_COOKIE` 中设置控制台 Cookie。 |
| `copilot`（账单报表） | 在 `TOKPULSE_QUOTA_COPILOT_TOKEN` 中设置有账单读取权限的令牌，用 `TOKPULSE_QUOTA_COPILOT_BILLING` 指定范围，例如 `{"tier":"business","organization":"acme"}`。 |
| `cursor` | 用 `options.quota.cursorPlan` 指定套餐，例如 `"pro"`。额度根据本机记录的 OpenCode 请求估算。 |

自定义来源的[定义格式](https://github.com/slkiser/opencode-quota/blob/v6.3.0/docs/readme/providers.md#custom-providers)支持远程 API 和本地估算。把定义组成 JSON 数组，写入环境变量 `TOKPULSE_QUOTA_CUSTOM`，然后在 `options.quota.custom` 中选用对应 ID，例如 `{"quota":{"custom":["my-gateway"]}}`。远程来源会把 API key 发往定义的 `url`；请核对地址，并在 `apiKeyEnv` 中填写存放密钥的**环境变量名**。

</details>

### 统计说明

侧栏 `total` 包含未缓存输入、缓存读写、输出和推理 token。`cache` 百分比是缓存
命中率：缓存读取量占未缓存输入、缓存读取和缓存写入总量的比例。详情中可查看
各项 token 数和费用。

任务耗时覆盖当前会话及有效子 agent 的活跃时段，重叠的并行工作只计一次。
所有有效工作结束后停止计时。耗时根据已记录的活动计算，缺失的历史时段无法补算。

已识别的 Magic Context 维护任务（如 historian、dreamer）及其后代不计入用量和耗时。
用户会话中的维护摘要只排除对应消息，其余会话内容继续统计。

## 数据保存

默认运行数据保存在会话所属目录的 `.tokpulse/` 中，响应历史文件为
`.tokpulse/data/history.jsonl`。`maxRecords` 控制历史明细的保留条数，长期累计
独立保存，历史裁剪后继续保留。

会话或子 agent 移动后，插件会联合读取新旧目录的数据。**请保留原目录中的
`.tokpulse/`**，以便继续查看已记录的用量和任务耗时。

升级时会自动迁移默认位置的旧数据，并清理旧的根目录锁文件夹。自定义数据路径
继续沿用原配置。

将 `.tokpulse/` 写入 `.git/info/exclude` 可仅在本地忽略；写入 `.gitignore` 则可
随仓库共享该规则。

在全局或项目的 `AGENTS.md` 中加入以下规则，可让 agent 维护忽略项：

```text
在 Git 仓库中忽略 Token Pulse 的本地运行目录 .tokpulse/。
共享忽略规则写入 .gitignore；仅本地生效的规则写入 .git/info/exclude。
仓库内使用自定义数据路径时，也忽略对应的数据文件和写入锁目录。
```

## 配置项

在插件项的 `options` 对象中设置：

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `historyPath` | `.tokpulse/data/history.jsonl` | 相对于各会话目录的历史文件路径，也可使用绝对路径。 |
| `runsPath` | 历史文件同目录的 `runs.jsonl` | 活动时间数据路径。 |
| `maxRecords` | `1000` | 历史明细保留条数。 |

例如，以下 `options` 自定义详情快捷键：

```json
{
  "keybinds": {
    "oc-tps.details": "ctrl+shift+y,<leader>y"
  }
}
```

将 `keybinds.oc-tps.details` 设为 `false` 或 `"none"` 可关闭该快捷键，仍可用命令
打开详情。

## 开发

```sh
bun test --timeout 30000
```

许可证：[AGPL-3.0-or-later](LICENSE)。
