// 次流程 DOM 读取与点击辅助（从 scripts/probe.js 复制并裁剪，仅次流程使用）。
// 文案取自 dact-app 的 i18n；前端改文案时这里同步，主流程 probe.js 不受影响。
import { POLL_MS, WAIT_MS, debug, sleep } from './config.js'
import { evalInPage, evaluateHandleSafe } from './runtime.js'

// 录音房间标题与错误文案（room-entry-copy.ts / header-section.tsx）
export const ROOM_TITLE = ['Recording Room', '录音房间']
export const ROOM_ERROR = ['无法加入', 'Cannot join', '链接不可用', 'Link unavailable', '房间已关闭', 'Room closed', '你已离开房间', 'You left the room']
export const YOU_ARE_PREFIX = ['You are ', '你是']
export const ROOM_ROLE_BADGE = { A: ['Recorder A', '录音人 A'], B: ['Recorder B', '录音人 B'] }

// 无更多条目类提示（等待页入场按钮被配额/无主题/无权限拦住时使用）
export const NO_MORE_ITEMS = [
  '当前批次暂无条目可领，本轮采集结束。',
  'This batch has no items left. This collection round is done.',
  '当前主题条目已用完',
  'This theme has no items left',
  '当前范围没有可领取的主题。',
  'No themes left to claim in this scope.',
  '您当前的可用采集时长已用完，无法领取下一条',
  'You have used up your available collection time. You cannot claim the next item.',
  '您当前的可用采集时长已用完，无法加入房间',
  'You have used up your available collection time. You cannot join a room.',
]

// 录音房间控件文案（room-copy-tables/zh-CN.ts、en-US.ts）
export const ROOM_BTN = {
  start: ['Start', '开始'],
  pause: ['Pause', '暂停'],
  resume: ['Resume', '继续'],
  reRecord: ['Re-record', '重录'],
  submit: ['Submit', '提交'],
  claimNext: ['Claim next', '领取下一条'],
  confirmStart: ['Confirm start', '确认开始'],
  confirmResume: ['Confirm resume', '确认继续'],
  confirm: ['Confirm', '确认'],
  approve: ['Approve', '批准'],
  confirmSubmit: ['Confirm submit', '确认提交'],
  startReview: ['Start submit review', '开始提交试听'],
  listenPlay: ['Play', '播放'],
  listenPause: ['Pause', '暂停'],
}
// 录音状态行文案（main-column.tsx + presentation.ts），整段相等匹配
export const STATUS_TEXT = {
  recording: ['Recording', '录音中'],
  paused: ['Paused', '已暂停'],
  awaiting: ['Waiting for confirmations', '等待确认'],
  roundSubmitted: ['This round is submitted', '本轮已提交'],
}
export const DIALOG_TITLE = {
  start: ['Ready to start recording?', '准备好开始录音了吗？'],
  resume: ['Ready to resume?', '准备好继续了吗？'],
  reRecord: ['Discard this round and record again?', '丢弃本轮并重新录制？', 'Approve the re-record?', '批准重录？'],
  submitName: ['Submit this recording?', '提交这段录音？'],
  submitReview: ['Listen and confirm submit', '试听并确认提交'],
}
// 请求已发出、正在等其他参与者确认（waitingConfirmations：「等待确认：重录 · 1/2 · 10 秒」/
// 「Waiting for confirmations: re-record · 1 of 2 · 10 s」）。发起方被自动确认、不弹窗，
// 此状态下绝不能重复发起同一请求
export const AWAITING_CONFIRM = ['Waiting for confirmations', '等待确认']
// 重录生效过程中的状态提示（hintWorkerReRecording）
export const RERECORD_PROGRESS = ['Replacing this round…', '正在替换本轮…', '正在替换本轮']
// 断连导致的暂停原因。实测（run 0b2459ac/S5B）文案按角色名动态生成：
// 「Waiting for Recorder B to reconnect with the same recording.」，
// 所以用正则匹配而不是固定字符串
export const DISCONNECT_REASON = [
  /Waiting for .* to reconnect/i,
  /等待.*重新连接|等待.*重连/,
  /participant disconnected|有参与者断开连接/i,
  /disconnected\./i,
]
// 重连中提示（use-room-media / 席位状态）
export const RECONNECTING_HINT = ['Reconnecting', '重连中', '正在重连', 'Channel disconnected', '连接已断开']
export const LISTEN_TEXT = {
  ready: ['Listen-back complete. You can confirm submit.', '试听已达标，可以确认提交。'],
  expired: ['Confirmation expired', '确认已失效'],
}
export const SUBMIT_TEXT = {
  submitting: ['提交中…', 'Submitting…'],
  needsName: ['请为本段录音命名后再提交。', 'Name this take before submit.'],
}
export const FREE_OPTION = ['No topic · name it', '不绑定题目 · 自行命名']
export const FROZEN_HINT = ['已冻结', 'Frozen · result', '结果已冻结', 'Already frozen · result']
export const SUBMIT_SUCCESS = [
  '已保存并提交', 'saved + submitted',
  '同伴 ASR 已上传', 'peer ASR uploaded',
  '已保存（本端不提交条目）', 'saved (this seat does not submit the item)',
  '已保存（条目已由另一方提交）', 'saved (item already submitted by the other seat)',
]
export const SUBMIT_FATAL = [
  /Finalize 失败/, /Finalize failed/, /无法冻结录音结果/, /Could not freeze the recording result/,
  /molar 投递失败/, /molar delivery failed/, /已跳过 molar 保存/, /molar save skipped/,
  /投递未完成/, /delivery incomplete/, /提交失败/, /submit failed/,
  /complete-session 失败/, /complete-session failed/, /没有采集上下文/, /no collection context/,
]

// 读取页面 DOM 快照：录音房间根节点、弹窗、页面级按钮（不含弹窗内按钮）、页面级文案（不含弹窗内文案）、底层等待页
export function readUI(actor) {
  return evalInPage(actor, () => {
    const norm = (s) => (s || '').replace(/\s+/g, ' ').trim()
    const root = document.querySelector('#in-page-room-root')
    const inDialog = (el) => !!el.closest('[data-testid="room-dialog-scrim"]')
    const btnInfo = (el) => ({
      label: norm(el.getAttribute('aria-label') || el.textContent),
      enabled: el.getAttribute('aria-disabled') !== 'true',
    })
    const dialogs = [...document.querySelectorAll('[data-testid="room-dialog-scrim"]')].map((scrim) => ({
      text: norm(scrim.innerText),
      buttons: [...scrim.querySelectorAll('[role="button"]')].map(btnInfo).filter((b) => b.label),
      inputs: [...scrim.querySelectorAll('input')].map((el) => el.getAttribute('placeholder') || ''),
    }))
    const leafTexts = root
      ? [...new Set([...root.querySelectorAll('*')]
        .filter((el) => el.children.length === 0 && !inDialog(el))
        .map((el) => norm(el.textContent))
        .filter(Boolean))]
      : []
    const workspaceEl = document.querySelector('[data-testid="task-room-workspace"]')
    return {
      root: !!root,
      roomButtons: root
        ? [...root.querySelectorAll('[role="button"]')].filter((el) => !inDialog(el)).map(btnInfo).filter((b) => b.label)
        : [],
      labels: root ? [...root.querySelectorAll('[aria-label]')].map((el) => el.getAttribute('aria-label') || '') : [],
      texts: leafTexts,
      text: root ? norm(root.innerText) : '',
      dialogs,
      workspace: workspaceEl ? norm(workspaceEl.innerText).slice(0, 4000) : '',
    }
  })
}

export function hasExact(ui, labels) {
  return labels.some((label) => ui.texts.includes(label))
}

export function dialogWith(ui, titles) {
  return ui.dialogs.find((dlg) => titles.some((title) => dlg.text.includes(title))) ?? null
}

// 页面级按钮（不含弹窗内按钮）：优先返回可用的那个
export function roomButton(ui, labels) {
  const found = ui.roomButtons.filter((b) => labels.includes(b.label))
  return found.find((b) => b.enabled) ?? found[0] ?? null
}

// 录音进行中：状态行为「录音中」且暂停按钮可用（canPause 只在 phase === "recording" 时为真）
export function isRecordingLive(ui) {
  return hasExact(ui, STATUS_TEXT.recording) && !!roomButton(ui, ROOM_BTN.pause)?.enabled
}

// 暂停到位：状态行为「已暂停」且继续按钮可用
export function isPausedState(ui) {
  return hasExact(ui, STATUS_TEXT.paused) && !!roomButton(ui, ROOM_BTN.resume)?.enabled
}

// 真实鼠标点击一个 ElementHandle；元素已从 DOM 移除时返回 false
export async function clickElementHandle(handle) {
  const el = handle.asElement()
  if (!el) {
    await handle.dispose().catch(() => {})
    return false
  }
  try {
    await el.click()
    return true
  } catch (err) {
    debug('click failed:', String(err?.message ?? err))
    return false
  } finally {
    await el.dispose().catch(() => {})
  }
}

// 在指定标题的弹窗里点按钮（真实鼠标点击）；返回是否点到
export async function clickDialogButton(actor, titleLabels, buttonLabels) {
  const handle = await evaluateHandleSafe(actor, (titles, labels) => {
    const norm = (s) => (s || '').replace(/\s+/g, ' ').trim()
    const scrims = [...document.querySelectorAll('[data-testid="room-dialog-scrim"]')]
    const scrim = scrims.find((s) => titles.some((t) => norm(s.innerText).includes(t)))
    if (!scrim) return null
    return [...scrim.querySelectorAll('[role="button"]')].find((el) => {
      const label = norm(el.getAttribute('aria-label') || el.textContent)
      return labels.includes(label) && el.getAttribute('aria-disabled') !== 'true'
    }) ?? null
  }, titleLabels, buttonLabels)
  return clickElementHandle(handle)
}

// 点录音房间内的页面级按钮（排除弹窗内按钮）；返回是否点到
export async function clickRoomButton(actor, labels) {
  const handle = await evaluateHandleSafe(actor, (labels) => {
    const root = document.querySelector('#in-page-room-root')
    if (!root) return null
    return [...root.querySelectorAll('[role="button"]')].find((el) => {
      if (el.closest('[data-testid="room-dialog-scrim"]')) return false
      const label = (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim()
      return labels.includes(label) && el.getAttribute('aria-disabled') !== 'true'
    }) ?? null
  }, labels)
  return clickElementHandle(handle)
}

export async function clickByLabel(actor, labels) {
  const handle = await evaluateHandleSafe(actor, (labels) => {
    const root = document.querySelector('#in-page-room-root')
    if (!root) return null
    return [...root.querySelectorAll('[aria-label]')].find((el) =>
      labels.includes(el.getAttribute('aria-label') || '') && el.getAttribute('aria-disabled') !== 'true') ?? null
  }, labels)
  return clickElementHandle(handle)
}

export function dialogOpen(page) {
  return page.evaluate(() => !!document.querySelector('[data-testid="preflight-qc-dialog"]'))
}

// 按文案找按钮。scope：'dialog' 只在弹窗内找；'page' 在整个页面找
export async function findButtonHandle(page, labels, enabledOnly = false, scope = 'dialog') {
  const handle = await page.evaluateHandle((labels, enabledOnly, scope) => {
    let root = document
    if (scope === 'dialog') root = document.querySelector('[data-testid="room-dialog-scrim"]')
    else if (scope === 'room') root = document.querySelector('#in-page-room-root')
    if (!root) return null
    return [...root.querySelectorAll('[role="button"]')].find((el) =>
      (scope !== 'room' || !el.closest('[data-testid="room-dialog-scrim"]')) &&
      labels.includes((el.textContent || '').trim()) &&
      (!enabledOnly || el.getAttribute('aria-disabled') !== 'true')) ?? null
  }, labels, enabledOnly, scope)
  const element = handle.asElement()
  if (!element) await handle.dispose()
  return element
}

export async function findButton(page, labels, enabledOnly = false, scope = 'dialog') {
  const el = await findButtonHandle(page, labels, enabledOnly, scope)
  if (!el) return false
  await el.dispose()
  return true
}

export async function clickButton(actor, labels, scope = 'dialog') {
  const el = await findButtonHandle(actor.page, labels, true, scope)
  if (!el) throw new Error(`找不到可点击的按钮"${labels[0]}"（scope=${scope}）。${await dialogTextOf(actor.page)}`)
  debug(actor.name, 'click', labels[0])
  await el.click()
  await el.dispose()
}

async function dialogTextOf(page) {
  return page.evaluate(() => {
    const el = document.querySelector('[data-testid="room-dialog-scrim"]')
    return el ? el.innerText.replace(/\s+/g, ' ').slice(0, 300) : '（无确认弹窗）'
  }).catch(() => '')
}

export { WAIT_MS, POLL_MS, sleep }
