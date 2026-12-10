# TeleAI 每日登录奖励

统一插件内置的 TeleAI 模块默认启用每日登录请求。DSH 运行期间，每分钟检查一次北京时间日期，为每个启用且有令牌的账号每天最多调用一次：

`GET https://agent.teleai.com.cn/superCowork/sapi/user/portal/companyStore/checkTask?type=daily_login`

启动时会立即检查；当天未运行 DSH 时不会请求，下一次启动处理当天，不补报历史日期。请求前写入 `~/.dsh/plugin-data/dsh-teleai/state.json` 的 `dailyLogin` 记录，超时或重启不重复请求。接口 HTTP 成功且业务响应确认成功时记录 accepted；这不代表已核对实际积分到账。失败或结果未知时请在星辰网页核实。

在 TeleAI 的 `config.json` 设置 `"autoDailyLogin": false` 可关闭；插件状态接口也返回开关及当天结果。只请求每日登录奖励，不自动运行对话、文件上传或其他任务。登录令牌仅从本机账号池读取，不从抓包文件复制。
