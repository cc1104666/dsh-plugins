# 统一模型池 / dsh-model-pool

一个 DSH 插件，内置 WorkBuddy、Trae、NoTrack、LightVela、TeleAI 星辰的平台实现与账号管理界面。按模型组织平台成员，通过一个 OpenAI Chat Completions 入口调用；当前平台额度、账号或连接不可用时，依次尝试池中下一个平台。

The plugin bundles five platform adapters and their account-management interfaces. Configure ordered platform/model members per pool and call them through one local OpenAI-compatible gateway, with failover before response content begins.

## 安装

在 DSH 桌面端打开 **插件 → 添加插件**，输入：

```text
github:cc1104666/dsh-plugins#path:/packages/dsh-model-pool
```

安装后重启 DSH，打开 **设置 → 统一模型池**。不需要另外安装五个平台插件，也不需要执行构建脚本。

已有对应独立插件时，先停用它们，再启用本插件，避免同一平台的端口、路由和模型注册重复。原有账号数据会沿用。Windows 用户也可以在本目录运行 `./install.ps1`：脚本备份桌面 profile、停用五个独立 bundle，并迁移已有 WorkBuddy / Trae / TeleAI 的配置引用；原包文件与账号数据保留。

通过命令行管理 `dsh web` 时，指定你实际使用的 profile：

```sh
dsh plugin --profile web add "github:cc1104666/dsh-plugins#path:/packages/dsh-model-pool"
```

已在 Windows DSH NEXT 2.0.22-next / DSH 0.2.2-rc.1 验证。其他系统的宿主运行与平台登录流程尚未验证；需要 Node.js 22.19+ 或 24+。WorkBuddy / Trae 是否仍需对应桌面客户端，取决于所用登录方式。

## 配置与调用

1. 在五个平台页签中登录或检查已有账号。NoTrack 不需要登录。
2. 进入“模型池与统一出口”管理页，目录会自动获取。
3. 导入目录或新建模型池，从下拉框选择平台模型并调整顺序。
4. 保存配置，在其他客户端填写统一入口、调用密钥和模型池 ID。

| 项目 | 地址 / 说明 |
| --- | --- |
| 本机 Base URL | `http://127.0.0.1:44110/v1` |
| 管理页 | `http://127.0.0.1:44110/`，可从 DSH 内打开 |
| 调用协议 | OpenAI Chat Completions，支持 JSON 与 SSE |
| 调用密钥 | 本机随机生成，在管理页查看 |
| 模型 ID | 你保存的模型池 ID |

调用密钥和管理密钥分开。自定义 OpenAI 兼容平台也可加入，无鉴权端点可以留空平台 Key。刷新目录保留已有模型池和调用顺序；新增平台或修改地址、密钥后，先保存再获取目录。

外部 `/v1/models` 只返回已启用、包含启用成员的模型池。首次安装池列表为空，需要导入或新建后保存。完全相同的模型 ID 可以导入同一池；`auto`、NoTrack 和版本不同的模型不会自动当作等价模型。

TeleAI 页签提供扫码/短信登录、手动添加 X-Token、账号启停、模型刷新。自动登录需要本机 Chrome 或 Edge；登录数据沿用 `~/.dsh/plugin-data/dsh-teleai/`。平台签名在本机完成，多账号轮换耗尽后由统一模型池切换平台。TeleAI 的 `chat-pro`、`chat-flagship`、`chat-flash` 是平台路由名，不自动映射成其他品牌模型。0.3.0 升级只新增 TeleAI 平台入口，保留旧池和调用顺序；需选择或导入它的模型并保存后才参与调用。目录来自适配器缓存/兜底清单，不代表账号一定有额度。

## TeleAI 每日自动签到

默认开启：DSH 启动时及运行期间检查北京时间日期，每个启用账号每天最多请求一次 `companyStore/checkTask?type=daily_login`。请求记录落盘，重启、失败或超时不会造成当天重复领取。关闭 DSH 时不执行，下次启动处理当天，不补报历史日期。不会自动运行对话或文件上传任务。

在 `~/.dsh/plugin-data/dsh-teleai/config.json` 设置 `"autoDailyLogin": false` 可关闭。业务响应成功表示平台已接受请求，实际奖励以星辰页面为准。完整说明见 [DAILY-LOGIN.md](DAILY-LOGIN.md)。

## 切换行为

成员从上到下尝试，平台内部的账号池由内置适配器管理；NoTrack 没有账号池。额度、登录权限或模型不可用冷却 10 分钟；临时限流与网络错误冷却 30 秒。可在管理页清除冷却。

参数错误直接报错。开始输出正文、思考或工具调用后，不再重放或拼接另一平台的回复；中断通过 SSE 错误返回。全部成员不可用时返回 HTTP 503、`no_callable_accounts` 和“该模型已无可调用账户”。

本插件不提供 Anthropic Messages 或 Responses API。模型能力和可用额度取决于上游账号与套餐。

## 数据与网络

账号与密钥保存在本机 DSH 数据目录，不随本包分发：

- 模型池配置：`~/.dsh/plugin-data/dsh-model-pool/config.json`。
- WorkBuddy / Trae：沿用对应适配器的 DSH 账号文件、账号库与设置。
- NoTrack / LightVela：`~/.dsh/plugin-data/dsh-notrack/` 与 `~/.dsh/plugin-data/dsh-lightvela/`。
- TeleAI：`~/.dsh/plugin-data/dsh-teleai/`，包含明文账号令牌及独立登录浏览器数据；请勿分享或提交。

插件读取用户已有登录或由用户在界面中授权登录，向所选平台发送模型请求，消耗该平台自己的额度。LightVela 会读取用户自己云实例中的模型网关密钥。内置适配器可能执行本地客户端检查或登录辅助进程；具体行为见相应源码与第三方说明。

网关仅监听本机回环地址。DSH 退出后入口停止。WSL / Docker 需要使用 Windows 的当前 WSL 网关地址并配置转发；Windows 管理员 PowerShell 运行 `./configure-wsl.ps1` 可仅向 WSL 网卡及其子网开放统一端口。不要直接把管理入口暴露到公网。

## 内置组件与开发

内置平台代码以固定版本保存在 `providers/`，上游作者、仓库与许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。WorkBuddy 和 Trae 保留原作者 MIT 许可与上游仓库信息，并包含本项目的固定端口桥接补丁。`providers.lock.json` 记录文件摘要。这个插件自身提供模型池配置、统一鉴权、跨平台切换与冷却管理，不是只安装依赖的集合包。

```sh
# 修改浏览器入口后组装；不会联网或读取账号数据
node assemble.mjs

# 语法检查和本地模拟测试；不调用真实付费模型
npm run check
node --test embedded.test.mjs gateway.test.mjs teleai.test.mjs daily-login.test.mjs

# 打包，不运行安装或构建生命周期脚本
npm pack --ignore-scripts
```

MIT。第三方版权归相应作者所有。
