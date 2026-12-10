import { randomUUID } from 'node:crypto'
import { enabledAccounts } from './upstream.js'

const ENDPOINT = 'https://agent.teleai.com.cn/superCowork/sapi/user/portal/companyStore/checkTask?type=daily_login'

export function beijingDay(timestamp) {
  return new Date(timestamp + 8 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

// 每账号每天最多发起一次；先落盘再请求，避免超时或重启造成重复领取。
export function createDailyLogin({ store, fetchImpl = fetch, now = Date.now, log = () => {} }) {
  let running = false
  let stopped = false
  let controller
  return {
    stop() { stopped = true; controller?.abort() },
    async tick() {
      if (running || stopped || store.config().autoDailyLogin === false) return
      running = true
      try {
        for (const account of enabledAccounts(store.config())) {
          if (stopped || store.config().autoDailyLogin === false) break
          const day = beijingDay(now())
          const saved = store.state()?.dailyLogin
          const records = saved?.day === day ? saved.accounts || {} : {}
          if (Object.hasOwn(records, account.id)) continue
          const record = { at: now(), status: 'pending', message: '请求已发起，结果待确认' }
          store.patchState({ dailyLogin: { day, accounts: { ...records, [account.id]: record } } })
          controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), 15000)
          try {
            const response = await fetchImpl(ENDPOINT, {
              method: 'GET', redirect: 'error', signal: controller.signal,
              headers: {
                accept: 'application/json', 'content-type': 'application/json',
                origin: 'https://agent.teleai.com.cn', referer: 'https://agent.teleai.com.cn/teleagent',
                'x-token': account.token, 'x-app-version': store.config().appVersion || '3.2.0-rc.1',
                'x-os-type': 'web', 'x-superagent-device-id': account.deviceId || account.installId,
                'x-nonce': randomUUID(), 'x-timestamp': String(Math.floor(now() / 1000)),
              },
            })
            const data = await response.json().catch(() => null)
            const ok = response.ok && (data?.code === 0 || data?.code === 200 || data?.success === true)
            record.status = ok ? 'accepted' : 'failed'
            record.httpStatus = response.status
            record.message = ok ? '每日登录请求已被平台接受；奖励以平台记录为准' : '平台未确认成功，请在星辰网页查看领取状态'
          } catch {
            record.status = 'unknown'
            record.message = '网络中断或超时，领取结果未知；今日不重复请求'
          } finally { clearTimeout(timer); controller = undefined }
          store.patchState({ dailyLogin: { day, accounts: { ...records, [account.id]: record } } })
          log(`每日登录 ${account.id}：${record.message}`)
        }
      } finally { running = false }
    },
  }
}
