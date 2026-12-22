// 次流程运行辅助：浏览器 actor 的创建、页面跳转后的重绑、页面求值。
import { PuppeteerAgent } from '@midscene/web/puppeteer'
import { attachFakeMic } from '../fake-mic.js'
import {
  BASE_URL, TOKEN_KEY, NAVIGATION_ERROR, WAIT_MS, debug, sleep,
} from './config.js'

export async function openActor(browser, runId, name, token) {
  const context = await browser.createBrowserContext() // 隔离的 cookie 和 localStorage
  const page = await context.newPage()
  await attachFakeMic(page)
  const actor = { name, token, runId, context, page, agent: createAgent(page, runId, name, 0), rebinds: 0 }
  if (debug.enabled) {
    context.on('targetcreated', (t) => debug(name, 'targetcreated', t.type(), t.url()))
    context.on('targetdestroyed', (t) => debug(name, 'targetdestroyed', t.type(), t.url()))
    page.on('framedetached', (f) => debug(name, 'framedetached', f.url()))
  }
  return actor
}
debug.enabled = process.argv.includes('--debug')

export function createAgent(page, runId, name, rebinds) {
  const suffix = rebinds ? `-r${rebinds}` : ''
  return new PuppeteerAgent(page, {
    reportFileName: `${runId.slice(0, 8)}-${name}${suffix}`,
    groupName: `DACT 拨测 COLLECTOR_${name}`,
  })
}

export async function login({ page, token }) {
  await page.goto(BASE_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 })
  await page.evaluate((key, value) => localStorage.setItem(key, value), TOKEN_KEY, token)
  await page.goto(BASE_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 })
}

// 在某一方上执行操作，失败时标记是哪一方
export async function on(actor, fn) {
  try {
    return await fn(actor)
  } catch (err) {
    if (err && typeof err === 'object') err.actor ??= actor.name
    throw err
  }
}

// 单方操作前先把它的窗口放到前台：有头模式下被遮挡的窗口截图可能失败
export async function focusOn(actor, fn) {
  await actor.page.bringToFront().catch(() => {})
  return on(actor, fn)
}

// 双方同时执行同一操作，等双方都结束后再判断成败
export async function both(A, B, fn) {
  const results = await Promise.allSettled([on(A, fn), on(B, fn)])
  const rejected = results.find((r) => r.status === 'rejected')
  if (rejected) throw rejected.reason
}

// 等页面跳转稳定，然后检查页面对象是否还可用；不可用时换成上下文里的新页面并重建 agent
export async function settle(actor) {
  await actor.page.waitForNetworkIdle({ idleTime: 1000, timeout: 15_000 }).catch(() => {})
  const pages = await actor.context.pages()
  const current = pages.at(-1)
  const detached = actor.page.isClosed() || actor.page.mainFrame().detached
  if (current && (current !== actor.page || detached)) {
    debug(actor.name, `rebind page (detached=${detached}, pages=${pages.length})`, current.url())
    await actor.agent.destroy().catch(() => {})
    if (current !== actor.page) await attachFakeMic(current).catch(() => {})
    actor.page = current
    actor.agent = createAgent(actor.page, actor.runId, actor.name, ++actor.rebinds)
  }
}

export async function evalInPage(actor, fn, ...args) {
  try {
    return await actor.page.evaluate(fn, ...args)
  } catch (err) {
    if (!NAVIGATION_ERROR.test(String(err?.message ?? err))) throw err
    debug(actor.name, 'navigation error during DOM poll, rebinding:', err.message)
    await settle(actor)
    return await actor.page.evaluate(fn, ...args)
  }
}

export async function evaluateHandleSafe(actor, fn, ...args) {
  try {
    return await actor.page.evaluateHandle(fn, ...args)
  } catch (err) {
    if (!NAVIGATION_ERROR.test(String(err?.message ?? err))) throw err
    debug(actor.name, 'navigation error during DOM query, rebinding:', err.message)
    await settle(actor)
    return await actor.page.evaluateHandle(fn, ...args)
  }
}

// 轮询直到 check 返回真值；超时报错（消息含"超时"，归为 timeout）；interval 默认 500ms
export async function waitUntil(actor, check, ms, message, interval = 500) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const value = await check()
    if (value) return value
    await sleep(interval)
  }
  throw new Error(`${message}。${await dialogText(actor.page)}`)
}

export function dialogText(page) {
  return page.evaluate(() => {
    const el = document.querySelector('[data-testid="room-dialog-scrim"]')
    return el ? el.innerText.replace(/\s+/g, ' ').slice(0, 300) : '（无确认弹窗）'
  }).catch(() => '')
}

// 次流程统一使用 WAIT_MS（导出给 prefix/ops 用）
export { WAIT_MS }
