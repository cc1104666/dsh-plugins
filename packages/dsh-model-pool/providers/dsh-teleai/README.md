# dsh-teleai

把 **星辰超级智能体（TeleAgent，`agent.teleai.com.cn/teleagent`）** 接进 DeepSeek Harness 的模型选择器。

插件在本机起一个 OpenAI 兼容反代（默认 `127.0.0.1:43692`），给每个请求补上平台网关要求的
**两轮嵌套 HMAC 签名**，然后把响应原样透传。支持多账号轮换、模型清单自动同步。

## 为什么需要反代

上游 `/superCowork/sapi/api/v1/chat/completions` **本身就是 OpenAI 兼容的**（请求体、SSE chunk、
`usage`、`reasoning_content` 全对得上），所以插件不做协议翻译，只做两件事：

1. 每个请求现算签名（DSH 不会算，而且签名依赖 body 原始字节）；
2. 账号池轮换（401/402/429 自动换下一个号）。

## 签名算法（superagent-auth-v1）

2026-11 起网关开始真验签，缺头 / 签错分别回 `40101` / `40103` / `40104`。

```
K        = X-Token 去掉 "<tenant>:" 后的 JWT 第 3 段（签名段）
m1       = "superagent-auth-v1/{token}/{installId}/{ts}/{nonce}"        ← 斜杠
sig1     = hex(HMAC_SHA256(K, m1))
bodyHash = hex(SHA256(实际发出的 body 原始字节))
m2       = "superagent-auth-v1\n{METHOD}\n{signPath}\n{ts}\n{nonce}\n{appVersion}\n{bodyHash}"  ← 换行
sig2     = hex(HMAC_SHA256(sig1, m2))    → X-Superagent-Signature
```

坑（都踩过）：

- 两轮分隔符**不同**：第一轮 `/`，第二轮 `\n`
- `ts` 是**秒**，不是毫秒（毫秒会报 40103）
- 头里版本是 `v1`，消息里的方案常量是 `superagent-auth-v1`，两个不同字符串
- `bodyHash` 必须对应**真正发出去的字节** —— 所以插件一个字节都不改请求体
- `installId` 随机 UUID 就行，网关只把它当签名材料，不校验注册关系（实测换新的照样 200）

模型清单接口 `/api/v1/model-options` 走的是**另一套头**：普通 `x-nonce` + `x-timestamp`
（不是 `x-superagent-*`），不带签名。搞混会 40101。

## 用起来

### 方式一：扫码登录（不用碰 token）

1. 打开插件面板 → 点「**扫码登录**」。
2. 浏览器里会打开平台登录页，用手机扫码（微信 / 小翼管家 / 天翼云盘），或者切短信登录。
3. 登录成功后浏览器自动跳回本机，面板 2 秒内自己变成「登录成功」，账号已经加好了。

原理：平台的 SSO 入口 `/aicloud-api/upms/public/auth/authorize` **不校验** `redirect_uri`，
所以插件把它指向 `http://127.0.0.1:<反代端口>/auth/callback`；登录完浏览器带着 `code`
跳回本机，插件拿 `code` 调 `/superCowork/sapi/cowork/auth` 换 `x-token`。全程 token 不出本机。

浏览器没自动弹出来时，面板上会把登录地址列出来，点一下就行。

### 方式二：手动粘 token（兜底）

1. 浏览器登录 `agent.teleai.com.cn/teleagent`。
2. F12 → Application → Cookies → 复制 `x-token`（形如 `Em9xR4:eyJhbGci…`，**整段**）。
3. 面板 →「+ 添加」→ 粘贴 → 保存。
4. 点「刷新模型」，模型选择器里出现 智能 / 旗舰 / 极速 / Xing4.1 / Qwen4-Max / Kimi K3.1。

面板还能：单账号「试一句」、看 token 剩余天数、增删账号、改站点参数（`appVersion` 撞上
`40301 客户端版本过低` 时改这里）。


## 数据落在哪

- `~/.dsh/plugin-data/dsh-teleai/config.json` —— 账号池（含 token 明文）+ 站点参数
- `~/.dsh/plugin-data/dsh-teleai/state.json` —— 反代端口、注册结果

token 只在本机，不会外发；但**是明文存的**，共用这台机器时注意。

## 安装

```
cp -r dsh-teleai ~/.dsh/profiles/desktop/node_modules/
```

`~/.dsh/profiles/desktop/package.json` 里加：

```json
"dependencies": { "dsh-teleai": "file:C:/path/to/dsh-teleai" },
"dsh": { "profile": { "bundles": [ ..., "dsh-teleai" ] } }
```

重启 DSH 生效。

## 自测

```
node scripts/selftest.mjs                                  # 纯本地
TELEAI_TOKEN='Em9xR4:eyJ...' node scripts/selftest.mjs     # 加跑真实端到端
node scripts/smoke-host.mjs                                # 假 ctx 跑一遍 apply
node scripts/test-login.mjs                                # 扫码登录回调（假 fetch）
```
