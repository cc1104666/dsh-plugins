# 内置平台组件

统一模型池包含以下插件的固定版本发行代码，不要求用户另行下载或启用这些插件。

| 组件 | 版本 | 作者 / 来源 | 许可证 |
| --- | --- | --- | --- |
| dsh-connect-workbuddy | 5.31.0 | dingminhua, https://github.com/dingminhua/dsh-connect-workbuddy | MIT |
| dsh-connect-trae | 4.18.7 | dingminhua, https://github.com/dingminhua/dsh-connect-trae | MIT |
| dsh-notrack | 0.1.0 | 本机开发版，原包元数据保存在 providers/dsh-notrack/package.json | MIT（原包声明） |
| dsh-lightvela | 0.2.0 | cc1104666, https://github.com/cc1104666/dsh-plugins | MIT |
| dsh-teleai | 0.2.0 | 本机开发版，原包元数据保存在 providers/dsh-teleai/package.json | MIT（原包声明） |

原作者版权、随包许可证及第三方声明保存在对应 providers 目录。WorkBuddy 和 Trae 的 index.sentinel.js 与 sentinel-bridge.mjs 包含本项目已有的固定端口桥接补丁。TeleAI 0.2.0 发行代码增加 daily-login.js，并在 index.js、store.js 接入每日登录调度、开关与状态查询；不包含用户抓包或登录数据。其余发行代码按原样内置；前端组装仅替换模块加载入口，交给统一插件装配。

providers.lock.json 记录内置文件摘要。发行文件只包含代码与静态资源，不包含用户账号、登录令牌或模型池密钥。DSH 提供的宿主服务及模型运行库仍由 DSH 加载。
