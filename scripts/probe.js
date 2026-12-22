#!/usr/bin/env node
/**
 * probe.js：DACT 主流程双账号拨测调度脚本
 *
 * - 一个进程里开两个相互隔离的浏览器上下文，分别登录 COLLECTOR_A 和 COLLECTOR_B。
 * - 按固定顺序推进 9 个步骤，A 和 B 谁等谁由脚本决定，不靠轮询页面。
 * - 整个流程结束或失败后，才同时关闭两个浏览器，保证进房后两人一直在房间内。
 * - 每一步写一条记录，字段见方案文档第三节，追加到 midscene_run/records/probe_steps.jsonl。
 *
 * 用法：node scripts/probe.js [--headed]
 */

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import puppeteer from 'puppeteer'
import { PuppeteerAgent } from '@midscene/web/puppeteer'
import { attachFakeMic, setMicMode } from './fake-mic.js'

const ROOT = path.resolve(import.meta.dirname, '..')
process.chdir(ROOT) // Midscene 的报告和缓存写在当前目录的 midscene_run/ 下
process.loadEnvFile(path.join(ROOT, '.env'))

const HEADED = process.argv.includes('--headed')
const DEBUG = process.argv.includes('--debug') // 打印页面和 target 变化，排查页面跳转问题
const BASE_URL = requireEnv('DACT_BASE_URL')
const TOKEN_KEY = 'molar-tool-gui:auth-token'
const WAIT_MS = 120_000 // 等待对方操作、等待页面状态的上限
const RECORDS_FILE = path.join(ROOT, 'midscene_run', 'records', 'probe_steps.jsonl')
const ARTIFACT_DIR = path.join(ROOT, 'artifacts')

// ---------- 步骤定义 ----------
// 每一步拿到 { A, B }，A/B 各有 page 和 agent。
// 第 1～5 步双方各自完成，第 6 步 A 先前检、B 后前检，第 7～9 步由 A 发起、B 确认、再由 A 断言结果。

// 页面可能是中文或英文界面，提示词里同时写出两种文案。
// 第 1、3、5 步为 DOM 驱动（文案常量和页面读取函数见下方「第 1～5 步（DOM 操作）」）；
// 第 2 步操作仍由模型执行、断言改为 DOM 软断言（断言不通过只记告警，不算流程失败）；第 4 步仍由模型判断。
const STEPS = [
  {
    // DOM 驱动：已占席时等待页席位卡片 [data-testid="seat-roster"]，当前用户席位卡片（含「我」/「Me」徽章）显示「在线」/「online」。
    // 未占席时页面是可加入房间列表 [data-testid="member-home-my-room"]：B 先选定列表里第一个可加入房间，
    // A、B 依次点该房间的 Enter 按钮（[data-testid="member-enter-<room_id>"]，aria-label 为 Enter room / 进入房间）占席，再等席位在线
    name: '加入房间',
    run: async ({ A, B }) => {
      await both(A, B, login)
      const preferred = await on(B, pickJoinableRoom)
      debug('A', 'join preferred room from B list:', preferred)
      await joinSeatIfNeeded(A, preferred)
      await joinSeatIfNeeded(B, preferred)
      await both(A, B, waitSelfSeatOnline)
    },
  },
  {
    // 操作仍由模型完成（领取范围下拉框没有 testID / role，只能靠视觉定位）；断言改为 DOM 读取。
    // 断言是软断言：不通过只写入记录的 warnings 并打印告警，不会让本步失败、也不会影响流程结果
    name: '选择批次',
    run: ({ A, B }, ctx) => both(A, B, async (actor) => {
      // 领取范围可能已经保留了上次的选择，已选好时不再操作
      await actor.agent.aiAct('如果"领取范围"（Claim scope）显示"未选择"或为空，在下拉框中选择第一个可用的批次；如果已经显示批次名称，则不做任何操作')
      try {
        const { ok, scope } = await checkClaimScope(actor)
        if (!ok) ctx.warn(`[${actor.name}] 领取范围未显示批次名称（DOM 断言未通过，不计入流程失败）：${JSON.stringify(scope)}`)
      } catch (err) {
        ctx.warn(`[${actor.name}] 领取范围 DOM 断言异常（不计入流程失败）：${String(err?.message ?? err)}`)
      }
    }),
  },
  {
    // DOM 驱动：先确认两位采集员席位都显示在线，再点击 [data-testid="claim-panel"] 里的「进入房间 / Enter room」按钮。
    // 成功条件：出现 #in-page-room-root，标题为 Recording Room / 录音房间，头部徽章标注当前用户角色
    // （You are … (Recorder A/B) / 你是…（录音人 A/B））
    name: '进入房间',
    run: async ({ A, B }) => {
      await both(A, B, waitBothSeatsOnline)
      await both(A, B, async (actor) => {
        await clickEnterRoom(actor)
        await settle(actor)
        await waitRoomEntered(actor)
      })
    },
  },
  {
    // 同一沙箱环境下每个账号只需确认一次，之后进房不再弹出；没有弹窗时本步记为 skipped
    name: '确认数据授权',
    run: async ({ A, B }) => {
      const shown = { A: false, B: false }
      await both(A, B, async (actor) => {
        shown[actor.name] = await actor.agent.aiBoolean('页面上是否显示数据授权弹窗？只看数据授权，"Recording setup"（录音设置）弹窗不算')
        debug(actor.name, 'data authorization dialog shown:', shown[actor.name])
        if (!shown[actor.name]) return
        await actor.agent.aiAct('在数据授权弹窗中勾选需要同意的选项（如有），然后点击确认或同意按钮')
        await waitFor(actor, '数据授权弹窗已关闭')
      })
      return shown.A || shown.B ? 'success' : 'skipped'
    },
  },
  {
    // DOM 驱动：设备信息在「Recording setup / 录音设置」弹窗中编辑（进房后自动弹出；没弹出时点左侧 EDIT / 编辑 打开）。
    // 流程：选 Recording language → 选 Microphone（Overlay portal 里的 menuitem）→ 点 Continue / Save（绝不点 Leave room）。
    // 保存后自动弹出 Preflight 前检弹窗属正常；成功条件：弹窗关闭且左侧 RECORDING SETUP 摘要显示 Language 和 Device
    name: '编辑设备信息',
    run: ({ A, B }) => both(A, B, async (actor) => {
      await ensureSetupDialog(actor)
      await pickSetupSelect(actor, 'language')
      await pickSetupSelect(actor, 'mic')
      await submitSetupDialog(actor)
      await waitSetupSaved(actor)
    }),
  },
  {
    // 前检弹窗"Preflight"分三步：1·Mic、2·Voice、3·Leak。声音由虚拟麦克风提供（scripts/fake-mic.js）。
    // 成功条件：两位采集员席位卡片里的音频图标都变绿（Audio ready / 音频就绪），
    // 此时两边前检都已通过、音频就绪，开始录音按钮随之亮起（见方案文档步骤 6 的成功条件）。
    // A 提交前检后 B 再做，避免两个窗口同时跑前检（后台窗口计时和采集会变慢）。
    // 前检弹窗内的按钮文案固定，直接用 DOM 操作，不调用模型；按钮文案改版时改 PREFLIGHT_TEXT
    name: '完成前检',
    run: async ({ A, B }) => {
      await on(A, runPreflight)
      await on(B, runPreflight)
      // 双方席位都在两边页面上展示，各自确认一次，并在报告里留一张截图
      for (const actor of [A, B]) {
        await focusOn(actor, async () => {
          await waitBothAudioReady(actor)
          await actor.agent.recordToReport('完成前检', { content: '两位采集员音频图标已变绿，开始录音按钮可用' })
        })
      }
    },
  },
  {
    // 全程 DOM 驱动：开始按钮、确认弹窗、录音中状态。确认弹窗 30 秒内未全员确认会被服务端作废，必须快速点击，不能调模型
    // 成功条件：双方页面都显示"录音中"（Recording / 录音中）且暂停按钮可用（dact-app: room/recording/derived-state.ts 的 canPause）
    name: '开始录音',
    run: async ({ A, B }) => {
      // 录音期间双方的虚拟麦克风都发出朗读声；确认弹窗要求双方麦克风都开着
      await setMicMode(A.page, 'speech')
      await setMicMode(B.page, 'speech')
      await both(A, B, ensureMicOpen)
      await focusOn(A, async (a) => {
        await waitUntil(a, async () => roomButton(await readUI(a), ROOM_BTN.start)?.enabled, 30_000, '开始录音：开始按钮可用超时', POLL_MS)
        if (!(await clickRoomButton(a, ROOM_BTN.start))) throw new Error('开始录音：点击开始按钮失败（元素已消失）超时')
      })
      // B 在确认弹窗里点「确认开始」；A 是发起方，通常自动确认（若 A 被要求手动确认，也在同一循环里点）。
      // 循环一直等到双方页面各自显示「录音中」为止（等待上限 WAIT_MS）
      await both(A, B, (actor) => confirmStartDialog(actor, { initiator: actor.name === 'A' }))
    },
  },
  {
    // 全程 DOM 驱动：A 点「提交」→ 双方在「试听并确认提交」弹窗里点播放、听满 10 秒、点「确认提交」→ 双方都出现「本轮已提交」
    // 端请求同样 30 秒过期：过期后弹窗保留，点「确认提交」会重新发起（见 use-submit-flow.ts）
    // 成功条件：双方都显示「本轮已提交」（This round is submitted），且至少一方冻结提示为「已保存并提交」
    name: '提交录音',
    // 第 7 步开始录音后先保持录制 2 分钟再提交（拉长录音时长）；等待期间不计入第 7、8 步耗时
    before: ({ A, B }) => holdRecording([A, B], RECORD_HOLD_MS),
    run: async ({ A, B }) => {
      await focusOn(A, async (a) => {
        await waitUntil(a, async () => roomButton(await readUI(a), ROOM_BTN.submit)?.enabled, RECORD_WAIT_MS, '提交录音：提交按钮可用超时（录满最短时长后可用）', POLL_MS)
        if (!(await clickRoomButton(a, ROOM_BTN.submit))) throw new Error('提交录音：点击提交按钮失败（元素已消失）超时')
      })
      await both(A, B, driveSubmitSeat)
      const [sa, sb] = await Promise.all([readUI(A).then(submitSeatState), readUI(B).then(submitSeatState)])
      if (!(sa.submitted && sb.submitted)) throw new Error(`提交录音：双方未都出现本轮已提交提示 assertion。A: ${sa.notice} | B: ${sb.notice}`)
      if (!(sa.savedOk || sb.savedOk)) throw new Error(`提交录音：未出现提交成功提示 assertion。A: ${sa.notice} | B: ${sb.notice}`)
    },
  },
  {
    // 领取下一条没有确认弹窗：双方各自点一次「领取下一条」，两次都点完后自动领取并打开下一条目
    // 成功条件：双方都出现新的下一条目录音房间（加载完成），或显示无更多条目提示
    name: '领取下一条目',
    run: async ({ A, B }) => {
      await both(A, B, async (actor) => {
        // 给旧房间根节点打标记，用于区分自动领取后新挂载的下一条目房间
        await evalInPage(actor, () => {
          const root = document.querySelector('#in-page-room-root')
          if (root) root.dataset.probeOldRoom = '1'
        })
        const outcome = await claimNextSeat(actor)
        debug(actor.name, 'claim next outcome:', outcome)
      })
    },
  },
]

// ---------- 第 1～5 步（DOM 操作） ----------
// 文案取自 dact-app 的 i18n（task-room-flow-copy.ts、task-list-copy.ts、room-copy-tables），前端改文案时同步这里。
// 等待页（task-rooms/components/workspace）：根 [data-testid="task-room-workspace"]、席位卡片 [data-testid="seat-roster"]、
// 进入按钮 [data-testid="claim-panel"]。录音房间是挂在 body 上的覆盖层 #in-page-room-root（web 端 in-page-room-host.tsx），
// 弹窗在 [data-testid="room-dialog-scrim"] 内；下拉选项（menuitem）在 Overlay portal 里、不在 scrim 内，要在整页找。
const SEAT_ROLE = { A: ['Collector A', '采集员 A'], B: ['Collector B', '采集员 B'] }
const SELF_BADGE = ['Me', '我']
const SEAT_ONLINE_SUFFIX = [' · online', ' · 在线'] // 席位卡片在线文案：`${name} · online / ${name} · 在线`（离线是 offline (seat held)）
const ROOM_ROLE_BADGE = { A: ['Recorder A', '录音人 A'], B: ['Recorder B', '录音人 B'] }
const YOU_ARE_PREFIX = ['You are ', '你是'] // 头部徽章：You are … (Recorder A) / 你是…（录音人 A）
const ENTER_ROOM_BTN = ['Enter room', '进入房间']
const CLAIM_SCOPE_LABEL = ['Claim scope', '领取范围']
const CLAIM_SCOPE_HINT = ['themes can be claimed in this scope', '当前范围可领取'] // 标签旁的「N themes can be claimed…」提示行
const CLAIM_SCOPE_OUTDATED = ['Claim scope cannot be changed', '领取范围暂不可改']
const SCOPE_UNSELECTED = ['Not selected', '未选择']
const SETUP_TITLE = ['Recording setup', '录音设置'] // 弹窗标题（Dialog 的标题在最前，用 startsWith 区分前检弹窗）
const SETUP_EDIT_BTN = ['Edit', '编辑'] // 左侧 RECORDING SETUP 面板的编辑按钮
const SETUP_PRIMARY_BTN = ['Continue', '继续', 'Save', '保存'] // 主按钮：必填时 Continue，否则 Save；保存中为 保存中… / Saving…
const SETUP_LEAVE_BTN = ['Leave room', '离开房间'] // 危险按钮，绝不点击
const SETUP_FIELD = { language: ['Recording language', '录制语言'], mic: ['Microphone', '麦克风'] }
const SETUP_PLACEHOLDER = { language: ['Select language', '选择语言'], mic: ['Select a microphone', '选择麦克风'] }
const SETUP_SUMMARY_KEY = { language: ['Language', '语言'], device: ['Device', '设备'] }
const NOT_PROVIDED = ['Not provided yet', '尚未填写']
const SETUP_DIALOG_WAIT_MS = 30_000 // 等设置弹窗出现（没弹出时点 Edit 打开）
const SETUP_SELECT_WAIT_MS = 45_000 // 等下拉可用（麦克风设备列表加载）并选中
const SETUP_SAVE_WAIT_MS = 60_000 // 等主按钮可用 + 保存完成

// 读取等待页席位卡片：每张卡片（seatCard）里有角色文字、可选「我 / Me」徽章、`${name} · 在线/online` 在线行
function readSeatsInPage(roleMap, selfBadges, onlineSuffixes) {
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim()
  const roster = document.querySelector('[data-testid="seat-roster"]')
  const workspace = document.querySelector('[data-testid="task-room-workspace"]')
  const panel = document.querySelector('[data-testid="claim-panel"]')
  const leafs = (el) => [...el.querySelectorAll('*')].filter((e) => e.children.length === 0)
  const seats = []
  if (roster) {
    const rosterLeafs = leafs(roster)
    for (const key of Object.keys(roleMap)) {
      const roleEl = rosterLeafs.find((e) => roleMap[key].includes(norm(e.textContent)))
      if (!roleEl) continue
      let card = roleEl
      while (card.parentElement && card.parentElement !== roster) card = card.parentElement
      const texts = leafs(card).map((e) => norm(e.textContent)).filter(Boolean)
      seats.push({
        key,
        isSelf: texts.some((t) => selfBadges.includes(t)),
        online: texts.some((t) => onlineSuffixes.some((sfx) => t.endsWith(sfx))),
        texts,
      })
    }
  }
  return {
    roster: !!roster,
    seats,
    rosterText: roster ? norm(roster.innerText) : '',
    panelText: panel ? norm(panel.innerText).slice(0, 400) : '',
    workspaceText: workspace ? norm(workspace.innerText).slice(0, 400) : '',
  }
}

function describeSeats(state) {
  if (!state) return '（未读到页面）'
  const seats = state.seats.map((s) => `${s.key}:${s.isSelf ? '我' : '他人'}/${s.online ? '在线' : '不在线'}`).join('，')
  return `席位=[${seats || '无'}] 席位卡=${state.rosterText.slice(0, 120)} 提示=${state.panelText.slice(0, 160)}`
}

// 未占席时的可加入房间列表（member-home/my-room-panel.tsx）：容器 [data-testid="member-home-my-room"]，
// 每行 [data-testid="member-join-row-<room_id>"]，按钮 [data-testid="member-enter-<room_id>"]（aria-label 为 进入房间 / Enter room）。
// 已占席时页面是等待页 [data-testid="task-room-workspace"]（SeatRoster 在其内）
function joinStateInPage() {
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim()
  const workspace = !!document.querySelector('[data-testid="task-room-workspace"]')
  const list = document.querySelector('[data-testid="member-home-my-room"]')
  const ids = []
  if (list) {
    for (const el of list.querySelectorAll('[data-testid^="member-enter-"]')) {
      const btn = el.matches('[role="button"]') ? el : (el.querySelector('[role="button"]') || el)
      const id = (el.getAttribute('data-testid') || '').slice('member-enter-'.length)
      if (id && btn.getAttribute('aria-disabled') !== 'true') ids.push(id)
    }
  }
  return {
    workspace,
    list: !!list,
    ids,
    listText: list ? norm(list.innerText).slice(0, 400) : '',
    bodyText: norm(document.body.innerText).slice(0, 300),
  }
}
const QUOTA_EXHAUSTED = ['已用完', 'used up']

// 第 1 步（未占席时）：B 读可加入列表，返回第一个可加入房间的 room_id；已占席返回 null
async function pickJoinableRoom(actor) {
  let last = null
  try {
    await waitUntil(actor, async () => {
      last = await evalInPage(actor, joinStateInPage)
      if (last.workspace) return 'seated'
      if (last.ids.length || QUOTA_EXHAUSTED.some((t) => last.listText.includes(t))) return 'list'
      return null
    }, WAIT_MS, '加入房间：等待可加入房间列表或等待页加载超时', 1000)
  } catch (err) {
    err.message = `${err.message} 页面文本=${(last?.bodyText ?? '').slice(0, 200)}`
    throw err
  }
  if (last.workspace) return null
  const exhausted = QUOTA_EXHAUSTED.find((t) => last.listText.includes(t))
  if (exhausted && !last.ids.length) throw new Error(`加入房间：可用采集时长已用完，无法加入房间 assertion（${exhausted}）。${last.listText.slice(0, 200)}`)
  return last.ids[0]
}

// 第 1 步（未占席时）：在可加入列表里点目标房间的 Enter 按钮占席，等等待页出现；已占席则直接返回
async function joinSeatIfNeeded(actor, preferredRoomId) {
  let last = await evalInPage(actor, joinStateInPage)
  if (last.workspace) return
  const pick = () => {
    const state = last
    if (preferredRoomId && state.ids.includes(preferredRoomId)) return preferredRoomId
    return state.ids[0]
  }
  // 列表可能还在加载或刷新，等目标房间出现
  await waitUntil(actor, async () => {
    last = await evalInPage(actor, joinStateInPage)
    if (last.workspace) return 'seated'
    const id = pick()
    return id ? 'ready' : null
  }, WAIT_MS, '加入房间：等待可加入房间列表中目标房间的 Enter 按钮超时', 1000)
  if (last.workspace) return
  const roomId = pick()
  const handle = await evaluateHandleSafe(actor, (id) => {
    const el = document.querySelector(`[data-testid="member-enter-${CSS.escape(id)}"]`)
    if (!el) return null
    const btn = el.matches('[role="button"]') ? el : (el.querySelector('[role="button"]') || el)
    return btn.getAttribute('aria-disabled') === 'true' ? null : btn
  }, roomId)
  if (!(await clickElementHandle(handle))) throw new Error(`加入房间：点击房间 ${roomId} 的 Enter 按钮失败（元素已消失）超时`)
  debug(actor.name, 'join clicked room', roomId)
  await settle(actor)
  let joined = null
  try {
    await waitUntil(actor, async () => {
      joined = await evalInPage(actor, joinStateInPage)
      if (joined.workspace) return true
      const exhausted = QUOTA_EXHAUSTED.find((t) => joined.bodyText.includes(t))
      if (exhausted) throw new Error(`加入房间：可用采集时长已用完，无法加入房间 assertion（${exhausted}）。${joined.listText.slice(0, 200)}`)
      return null
    }, WAIT_MS, `加入房间：点击房间 ${roomId} 的 Enter 后等待等待页出现超时`, 1000)
  } catch (err) {
    err.message = `${err.message} 页面文本=${(joined?.bodyText ?? '').slice(0, 200)}`
    throw err
  }
}

// 第 1 步成功条件：带「我 / Me」徽章的当前用户席位卡片显示在线（原来是 aiWaitFor）
async function waitSelfSeatOnline(actor) {
  let last = null
  try {
    await waitUntil(actor, async () => {
      last = await evalInPage(actor, readSeatsInPage, SEAT_ROLE, SELF_BADGE, SEAT_ONLINE_SUFFIX)
      return last.seats.some((s) => s.isSelf && s.online)
    }, WAIT_MS, '加入房间：等待带「我 / Me」标记的当前用户席位显示在线超时', 1000)
  } catch (err) {
    err.message = `${err.message}（${describeSeats(last)}）`
    throw err
  }
}

// 第 3 步进入房间前：两位采集员（Collector A / B）的席位卡片都在线
async function waitBothSeatsOnline(actor) {
  let last = null
  try {
    await waitUntil(actor, async () => {
      last = await evalInPage(actor, readSeatsInPage, SEAT_ROLE, SELF_BADGE, SEAT_ONLINE_SUFFIX)
      return last.seats.length === 2 && last.seats.every((s) => s.online)
    }, WAIT_MS, '进入房间：等待两位采集员席位都显示在线超时', 1000)
  } catch (err) {
    err.message = `${err.message}（${describeSeats(last)}）`
    throw err
  }
}

// 第 2 步软断言用：读取「领取范围 / Claim scope」字段值。
// 结构（batch-picker.tsx）：scopeBox > scopeLabelRow（标签 + 可选「· / 当前范围可领取 N 个主题。」）
// + scopeAnchor > Pressable > Text(字段值) + Text(▼/▲)，字段值未选时为「未选择 / Not selected」。
// 下拉框本身没有 testID / role，操作仍由模型完成；这里只读 DOM，不抛错（调用方把异常记为告警）
function claimScopeInPage(cfg) {
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim()
  const workspace = document.querySelector('[data-testid="task-room-workspace"]')
  if (!workspace) return { found: false, workspace: false }
  const leaves = [...workspace.querySelectorAll('*')].filter((e) => e.children.length === 0)
  const labelEl = leaves.find((e) => cfg.label.includes(norm(e.textContent)))
  if (!labelEl) return { found: false, workspace: true, workspaceText: norm(workspace.innerText).slice(0, 300) }
  const row = labelEl.parentElement
  const box = row?.parentElement ?? row
  const texts = box
    ? [...box.querySelectorAll('*')].filter((e) => e.children.length === 0).map((e) => norm(e.textContent)).filter(Boolean)
    : []
  const isNoise = (t) => cfg.label.includes(t) || t === '·' || t === '▼' || t === '▲' ||
    cfg.hint.some((h) => t.includes(h)) || cfg.outdated.some((o) => t.includes(o))
  const fieldText = texts.find((t) => !isNoise(t)) ?? null
  const outdated = texts.some((t) => cfg.outdated.some((o) => t.includes(o)))
  return { found: true, fieldText, outdated, texts, workspaceText: norm(workspace.innerText).slice(0, 300) }
}

async function checkClaimScope(actor) {
  const scope = await evalInPage(actor, claimScopeInPage, {
    label: CLAIM_SCOPE_LABEL,
    hint: CLAIM_SCOPE_HINT,
    outdated: CLAIM_SCOPE_OUTDATED,
  })
  const label = scope.found ? scope.fieldText : null
  const ok = !!label && !SCOPE_UNSELECTED.includes(label) && !scope.outdated
  return { ok, scope: { found: scope.found, label, outdated: scope.outdated ?? false, texts: scope.texts, workspaceText: scope.workspaceText } }
}

// 读取等待页 [data-testid="claim-panel"] 的按钮列表（进入房间按钮 aria-label = 可见文案）
function enterRoomInPage() {
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim()
  const panel = document.querySelector('[data-testid="claim-panel"]')
  if (!panel) return { panel: false }
  const buttons = [...panel.querySelectorAll('[role="button"]')].map((el) => ({
    label: norm(el.getAttribute('aria-label') || el.textContent),
    enabled: el.getAttribute('aria-disabled') !== 'true',
  }))
  return { panel: true, buttons, panelText: norm(panel.innerText).slice(0, 500) }
}

// 第 3 步：等「进入房间 / Enter room」按钮可用后真实点击。面板出现配额用尽 / 无主题 / 无权限提示时按 assertion 失败
async function clickEnterRoom(actor) {
  // 等待页入场提示（配额用尽 / 无主题 / 无权限），出现即说明无法进入房间（NO_MORE_ITEMS 定义在下方，函数内取用避免 TDZ）
  const ENTER_BLOCKED = [...NO_MORE_ITEMS, 'No recording permission', '暂无录音权限']
  const deadline = Date.now() + WAIT_MS
  let last = null
  let clickedOnce = false
  while (Date.now() < deadline) {
    last = await evalInPage(actor, enterRoomInPage)
    if (!last.panel) {
      // 已点过进入按钮且等待页面板消失：进入请求已生效，交给 waitRoomEntered 判断
      if (clickedOnce) return
      await sleep(POLL_MS)
      continue
    }
    // 已点过且按钮变成「进入中… / Entering…」：正在进入房间，交给 waitRoomEntered
    if (clickedOnce && last.buttons.some((b) => b.label.startsWith('进入中') || b.label.startsWith('Entering'))) return
    const ready = last.buttons.find((b) => b.enabled && ENTER_ROOM_BTN.includes(b.label))
    if (ready) {
      const handle = await evaluateHandleSafe(actor, (labels) => {
        const panel = document.querySelector('[data-testid="claim-panel"]')
        if (!panel) return null
        return [...panel.querySelectorAll('[role="button"]')].find((el) => {
          const label = (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim()
          return labels.includes(label) && el.getAttribute('aria-disabled') !== 'true'
        }) ?? null
      }, ENTER_ROOM_BTN)
      if (await clickElementHandle(handle)) {
        debug(actor.name, 'enter room clicked')
        return
      }
      clickedOnce = true
    } else {
      const blocked = ENTER_BLOCKED.find((t) => last.panelText.includes(t))
      if (blocked) throw new Error(`进入房间：进入房间按钮不可用 assertion（${blocked}）。${last.panelText.slice(0, 200)}`)
    }
    await sleep(POLL_MS)
  }
  throw new Error(`进入房间：等待「进入房间 / Enter room」按钮可用超时。按钮=${JSON.stringify(last?.buttons ?? [])} 面板文本=${(last?.panelText ?? '').slice(0, 220)}`)
}

// 第 3 步成功条件：#in-page-room-root 已加载，标题为 Recording Room / 录音房间，
// 头部徽章标注当前账号角色（You are … (Recorder A/B) / 你是…（录音人 A/B））
async function waitRoomEntered(actor) {
  const roleWords = ROOM_ROLE_BADGE[actor.name] ?? []
  const deadline = Date.now() + WAIT_MS
  let lastUi = null
  while (Date.now() < deadline) {
    lastUi = await readUI(actor)
    if (!lastUi.root) {
      const errHit = ROOM_ERROR.find((t) => lastUi.workspace.includes(t))
      if (errHit) throw new Error(`进入房间：房间打开失败 assertion（${errHit}）。${lastUi.workspace.slice(-200)}`)
      await sleep(500)
      continue
    }
    const errTitle = ROOM_ERROR.find((t) => lastUi.texts.includes(t))
    if (errTitle) throw new Error(`进入房间：房间打开失败 assertion（${errTitle}）。${lastUi.text.slice(0, 200)}`)
    if (hasExact(lastUi, ROOM_TITLE)) {
      const badge = lastUi.texts.find((t) => YOU_ARE_PREFIX.some((p) => t.startsWith(p)))
      if (badge && roleWords.some((w) => badge.includes(w))) return
    }
    await sleep(500)
  }
  const badge = lastUi?.texts.find((t) => YOU_ARE_PREFIX.some((p) => t.startsWith(p))) ?? '无'
  throw new Error(`进入房间：等待录音房间（Recording Room / 录音房间 + 角色徽章）加载超时。root=${!!lastUi?.root} 徽章=${badge} 文本=${(lastUi?.text ?? '').slice(0, 200)} 等待页=${(lastUi?.workspace ?? '').slice(-160)}`)
}

// 设置弹窗判定：Dialog 标题在 innerText 最前，用 startsWith 区分「Recording setup」和前检弹窗
function setupDialog(ui) {
  return ui.dialogs.find((dlg) => SETUP_TITLE.some((t) => dlg.text.startsWith(t))) ?? null
}

// 第 5 步：确保「Recording setup / 录音设置」弹窗已打开（进房后通常自动弹出，没弹出时点左侧 EDIT / 编辑）
async function ensureSetupDialog(actor) {
  const started = Date.now()
  const deadline = started + SETUP_DIALOG_WAIT_MS
  let clickedEdit = false
  let lastUi = null
  while (Date.now() < deadline) {
    lastUi = await readUI(actor)
    if (!lastUi.root) throw new Error('编辑设备信息：录音房间已关闭')
    if (setupDialog(lastUi)) return
    if (!clickedEdit && Date.now() - started > 3000) {
      clickedEdit = await clickRoomButton(actor, SETUP_EDIT_BTN)
      debug(actor.name, 'setup Edit clicked:', clickedEdit)
    }
    await sleep(POLL_MS)
  }
  throw new Error(`编辑设备信息：等待「Recording setup / 录音设置」弹窗打开超时（点了 Edit=${clickedEdit}）。房间文本=${(lastUi?.text ?? '').slice(0, 200)} 弹窗=${await dialogText(actor.page)}`)
}

// 在设置弹窗里找字段（FieldBlock 标签精确匹配）对应的 Select（role="combobox"）。
// wantElement=true 时返回元素（配合 evaluateHandleSafe），否则返回状态对象（配合 evalInPage）
function setupFieldInPage(titles, fieldLabels, wantElement) {
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim()
  const scrims = [...document.querySelectorAll('[data-testid="room-dialog-scrim"]')]
  const scrim = scrims.find((s) => titles.some((t) => norm(s.innerText).startsWith(t)))
  if (!scrim) return wantElement ? null : { scrim: false }
  const labelEl = [...scrim.querySelectorAll('*')]
    .find((e) => e.children.length === 0 && fieldLabels.includes(norm(e.textContent)))
  let combo = null
  if (labelEl) {
    let node = labelEl.parentElement
    while (node && node !== scrim) {
      const found = node.querySelector('[role="combobox"]')
      if (found) {
        combo = found
        break
      }
      node = node.parentElement
    }
  }
  if (wantElement) return combo
  return {
    scrim: true,
    hasField: !!labelEl,
    hasCombobox: !!combo,
    value: combo ? norm(combo.getAttribute('aria-label') || combo.textContent) : '',
    disabled: combo ? combo.getAttribute('aria-disabled') === 'true' : null,
    expanded: combo ? combo.getAttribute('aria-expanded') === 'true' : null,
    scrimText: norm(scrim.innerText).slice(0, 400),
  }
}

// 点整页 [role="menuitem"] 里第一个可用项（Overlay portal，不在 scrim 内）；返回是否点到
async function clickFirstMenuItem(actor, excluded = []) {
  const handle = await evaluateHandleSafe(actor, (excluded2) => {
    const norm = (s) => (s || '').replace(/\s+/g, ' ').trim()
    return [...document.querySelectorAll('[role="menuitem"]')].find((el) => {
      const label = norm(el.getAttribute('aria-label') || el.textContent)
      return !!label && el.getAttribute('aria-disabled') !== 'true' && !excluded2.includes(label)
    }) ?? null
  }, excluded)
  return clickElementHandle(handle)
}

// 第 5 步：选中一个 Select（language 或 mic）。combobox 的 aria-label 是 已选值 ?? 占位文案；
// 已是具体值则跳过；否则等可用（麦克风设备列表加载中不渲染 Select）→ 点开 → 点第一个 menuitem → 确认值已变
async function pickSetupSelect(actor, field) {
  const fieldLabels = SETUP_FIELD[field]
  const placeholders = SETUP_PLACEHOLDER[field]
  const deadline = Date.now() + SETUP_SELECT_WAIT_MS
  let last = null
  let lastComboClickAt = 0
  while (Date.now() < deadline) {
    last = await evalInPage(actor, setupFieldInPage, SETUP_TITLE, fieldLabels, false)
    if (!last.scrim) throw new Error(`编辑设备信息：设置弹窗已关闭，无法选择 ${fieldLabels[0]} 超时。${await dialogText(actor.page)}`)
    const value = last.value
    if (value && !placeholders.includes(value)) return
    if (!last.hasField || !last.hasCombobox || last.disabled) {
      await sleep(POLL_MS)
      continue
    }
    // 下拉已展开（或刚点开）时菜单里有 menuitem：直接点第一项
    let picked = await clickFirstMenuItem(actor, placeholders)
    if (picked) {
      debug(actor.name, `setup ${field} option picked`)
      await sleep(300)
    } else if (Date.now() - lastComboClickAt > 1500) {
      const combo = await evaluateHandleSafe(actor, setupFieldInPage, SETUP_TITLE, fieldLabels, true)
      if (await clickElementHandle(combo)) {
        lastComboClickAt = Date.now()
        debug(actor.name, `setup ${field} combobox clicked`)
      }
      await sleep(250)
    }
    await sleep(200)
  }
  throw new Error(`编辑设备信息：选择 ${fieldLabels[0]} 超时。当前值=${JSON.stringify(last?.value ?? '')} 弹窗文本=${(last?.scrimText ?? '').slice(0, 220)}`)
}

// 设置弹窗按钮：主按钮（Continue / Save）为 el.getAttribute('aria-label') || textContent 精确匹配且未禁用
function setupPrimaryInPage(titles, primaryLabels, wantElement) {
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim()
  const scrims = [...document.querySelectorAll('[data-testid="room-dialog-scrim"]')]
  const scrim = scrims.find((s) => titles.some((t) => norm(s.innerText).startsWith(t)))
  if (!scrim) return wantElement ? null : { scrim: false }
  const buttons = [...scrim.querySelectorAll('[role="button"]')].map((el) => ({
    el,
    label: norm(el.getAttribute('aria-label') || el.textContent),
    enabled: el.getAttribute('aria-disabled') !== 'true',
  }))
  const primary = buttons.find((b) => primaryLabels.includes(b.label) && b.enabled)
  if (wantElement) return primary?.el ?? null
  return {
    scrim: true,
    buttons: buttons.map(({ label, enabled }) => ({ label, enabled })),
    scrimText: norm(scrim.innerText).slice(0, 400),
  }
}

// 第 5 步：点击设置弹窗主按钮（Continue / Save；保存中为 保存中… / Saving…，不在列表里，等它恢复）。
// 只点主按钮，绝不点 Leave room / 离开房间（SETUP_LEAVE_BTN）
async function submitSetupDialog(actor) {
  const deadline = Date.now() + SETUP_SAVE_WAIT_MS
  let last = null
  while (Date.now() < deadline) {
    last = await evalInPage(actor, setupPrimaryInPage, SETUP_TITLE, SETUP_PRIMARY_BTN, false)
    if (!last.scrim) return // 弹窗已关闭，交给 waitSetupSaved 判断是否保存成功
    const primary = last.buttons.find((b) => SETUP_PRIMARY_BTN.includes(b.label) && b.enabled)
    if (primary && !SETUP_LEAVE_BTN.includes(primary.label)) {
      const handle = await evaluateHandleSafe(actor, setupPrimaryInPage, SETUP_TITLE, SETUP_PRIMARY_BTN, true)
      if (await clickElementHandle(handle)) {
        debug(actor.name, `setup primary clicked: ${primary.label}`)
        await sleep(300)
        return
      }
    }
    await sleep(POLL_MS)
  }
  throw new Error(`编辑设备信息：等待设置弹窗主按钮（Continue / Save）可用超时。按钮=${JSON.stringify(last?.buttons ?? [])} 弹窗文本=${(last?.scrimText ?? '').slice(0, 220)}`)
}

// 左侧 RECORDING SETUP 面板摘要（KeyValue：k=Language/语言、Device/设备，v=值，sub=设备类型）；只读 root 内非弹窗文字
function readSetupSummaryInPage(keys) {
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim()
  const root = document.querySelector('#in-page-room-root')
  const out = {}
  if (!root) return out
  const leaves = [...root.querySelectorAll('*')]
    .filter((e) => e.children.length === 0 && !e.closest('[data-testid="room-dialog-scrim"]'))
  for (const key of Object.keys(keys)) {
    const keyEl = leaves.find((e) => keys[key].includes(norm(e.textContent)))
    if (!keyEl) {
      out[key] = null
      continue
    }
    const kv = keyEl.parentElement
    const vals = [...kv.querySelectorAll('*')]
      .filter((e) => e.children.length === 0 && e !== keyEl)
      .map((e) => norm(e.textContent))
      .filter(Boolean)
    out[key] = vals[0] ?? ''
  }
  return out
}

// 第 5 步成功条件：设置弹窗已关闭（保存成功；随后弹出的 Preflight 前检弹窗不算），
// 且左侧 RECORDING SETUP 摘要的 Language、Device 都已填写（不是「尚未填写 / Not provided yet」）
async function waitSetupSaved(actor) {
  const deadline = Date.now() + SETUP_SAVE_WAIT_MS
  let last = null
  while (Date.now() < deadline) {
    const ui = await readUI(actor)
    if (!ui.root) throw new Error('编辑设备信息：录音房间已关闭')
    const dialogOpen = !!setupDialog(ui)
    const summary = await evalInPage(actor, readSetupSummaryInPage, SETUP_SUMMARY_KEY)
    last = { dialogOpen, summary }
    const summaryOk = ['language', 'device'].every((k) => summary[k] && !NOT_PROVIDED.includes(summary[k]))
    if (!dialogOpen && summaryOk) return
    await sleep(POLL_MS)
  }
  throw new Error(`编辑设备信息：保存后设置弹窗未关闭或左侧摘要未显示 Language / Device 超时。弹窗仍打开=${last?.dialogOpen} 摘要=${JSON.stringify(last?.summary ?? {})} 弹窗文本=${(await dialogText(actor.page)).slice(0, 200)}`)
}

// ---------- 前检（DOM 操作） ----------
// 按钮文案取自 dact-app i18n/room-copy-tables（en-US / zh-CN），前端改文案时同步这里
const PREFLIGHT_TEXT = {
  entry: ['Connect audio and finish preflight', 'Re-run checks', '连接音频并完成前检', '重新检测'],
  connect: ['Connect microphone', '连接麦克风'],
  next: ['Next', '下一步'],
  voiceStart: ['Start check', '开始检测'],
  leakStart: ['Capture leak test', 'Capture again', '开始串音采集', '重新采集'],
  submit: ['Submit device precheck', '提交设备检测'],
}
const VOICE_ATTEMPTS = 2 // 语音检测偶尔判"朗读不足"，最多测两次

async function runPreflight(actor) {
  const { page } = actor
  const T = PREFLIGHT_TEXT
  await page.bringToFront() // 当前操作方放到前台，避免后台窗口降频影响计时和采集
  await setMicMode(page, 'quiet')

  // 保存设备信息后弹窗通常已自动打开；没打开时点左侧入口
  if (!(await dialogOpen(page))) {
    await clickButton(actor, T.entry, 'page')
    await waitUntil(actor, () => dialogOpen(page), 15_000, '前检弹窗打开超时')
  }

  // 1 · Mic：音频已连接时弹窗会直接从 2 · Voice 开始
  if (!(await findButton(page, T.voiceStart))) {
    if (await findButton(page, T.connect, true)) await clickButton(actor, T.connect)
    await waitUntil(actor, () => findButton(page, T.next, true), 30_000, '1 · Mic：连接麦克风超时')
    await clickButton(actor, T.next)
    await waitUntil(actor, () => findButton(page, T.voiceStart), 10_000, '1 · Mic：点击 Next 后进入 2 · Voice 超时')
  }

  // 2 · Voice：静音 10 秒 + 朗读 10 秒；通过后 Next 才可点
  for (let attempt = 1; ; attempt++) {
    await waitUntil(actor, () => findButton(page, T.voiceStart, true), 15_000, '2 · Voice：Start check 可用超时')
    await setMicMode(page, 'guided')
    await clickButton(actor, T.voiceStart)
    await sleep(5000) // 等检测开始，Start check 会先隐藏
    const passed = await waitUntil(actor, async () => {
      if (await findButton(page, T.next, true)) return 'pass'
      if (await findButton(page, T.voiceStart, true)) return 'fail' // 检测结束但 Next 仍不可点
      return null
    }, 60_000, '2 · Voice：语音检测超时')
    await setMicMode(page, 'quiet')
    if (passed === 'pass') break
    if (attempt >= VOICE_ATTEMPTS) throw new Error(`2 · Voice：语音检测未通过 assertion。${await dialogText(page)}`)
    debug(actor.name, `voice check failed, retry ${attempt}:`, await dialogText(page))
  }
  await clickButton(actor, T.next)

  // 3 · Leak：播放参考音时麦克风保持安静；通过后 Submit 才可点
  await waitUntil(actor, () => findButton(page, T.leakStart, true), 10_000, '2 · Voice：点击 Next 后进入 3 · Leak 超时')
  await clickButton(actor, T.leakStart)
  await waitUntil(actor, () => findButton(page, T.submit, true), 30_000, `3 · Leak：泄漏检测未通过或超时`)
  await clickButton(actor, T.submit)
  await waitUntil(actor, async () => !(await dialogOpen(page)), 30_000, '提交前检后弹窗关闭超时')
  debug(actor.name, 'preflight submitted')
}

function dialogOpen(page) {
  return page.evaluate(() => !!document.querySelector('[data-testid="preflight-qc-dialog"]'))
}

function dialogText(page) {
  return page.evaluate(() => {
    const el = document.querySelector('[data-testid="room-dialog-scrim"]')
    return el ? el.innerText.replace(/\s+/g, ' ').slice(0, 300) : '（无确认弹窗）'
  }).catch(() => '')
}

// 按文案找按钮。scope：'dialog' 只在弹窗内找；'room' 只在录音房间内找且排除弹窗里的按钮；'page' 在整个页面找
// enabledOnly 时跳过禁用的按钮
async function findButtonHandle(page, labels, enabledOnly = false, scope = 'dialog') {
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

async function findButton(page, labels, enabledOnly = false, scope = 'dialog') {
  const el = await findButtonHandle(page, labels, enabledOnly, scope)
  if (!el) return false
  await el.dispose()
  return true
}

// 用真实鼠标点击（puppeteer ElementHandle.click 会滚动到可见并按下/抬起）
async function clickButton(actor, labels, scope = 'dialog') {
  const el = await findButtonHandle(actor.page, labels, true, scope)
  if (!el) throw new Error(`找不到可点击的按钮"${labels[0]}"（scope=${scope}）。${await dialogText(actor.page)}`)
  debug(actor.name, 'click', labels[0])
  await el.click()
  await el.dispose()
}

// 轮询直到 check 返回真值；超时报错（消息含"超时"，归为 timeout）；interval 默认 500ms
async function waitUntil(actor, check, ms, message, interval = 500) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const value = await check()
    if (value) return value
    await sleep(interval)
  }
  throw new Error(`${message}。${await dialogText(actor.page)}`)
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

// 第 6 步的最终判断：两位采集员席位卡片里的音频图标都变绿（无障碍标签为"Audio ready"/"音频就绪"）。
// 图标只有在该席位音频就绪且前检已提交（mediaReady）时才变绿，此时开始录音按钮也随之可用
// （dact-app: room/view-model/participants.ts 的 memberIcons、components/room-view.tsx 的 canStartRecording）
async function waitBothAudioReady(actor) {
  const deadline = Date.now() + WAIT_MS
  let last = null
  while (Date.now() < deadline) {
    try {
      last = await actor.page.evaluate(() => {
        const labels = [...document.querySelectorAll('[aria-label]')].map((el) => el.getAttribute('aria-label') || '')
        const ready = labels.filter((l) => l === 'Audio ready' || l === '音频就绪').length
        const start = [...document.querySelectorAll('[role="button"]')]
          .find((el) => /^\s*(Start|开始)\s*$/.test(el.textContent || ''))
        return { ready, startEnabled: start ? start.getAttribute('aria-disabled') !== 'true' : null }
      })
    } catch (err) {
      if (!NAVIGATION_ERROR.test(String(err?.message ?? err))) throw err
      await settle(actor)
      continue
    }
    if (last.ready >= 2 && last.startEnabled !== false) return
    await new Promise((r) => setTimeout(r, 2000))
  }
  throw new Error(`等待双方前检通过超时：音频就绪图标 ${last?.ready ?? 0} 个，开始录音按钮可用=${last?.startEnabled}`)
}

// ---------- 第 7～9 步（DOM 操作） ----------
// 确认弹窗 30 秒内无人确认会被服务端作废，必须用 DOM 轮询 + 真实点击快速响应，不调用模型。
// 文案取自 dact-app 的 i18n（room-copy-tables/zh-CN.ts、en-US.ts，room-entry-copy.ts，task-list-copy.ts），前端改文案时同步这里
const ROOM_BTN = {
  start: ['Start', '开始'],
  pause: ['Pause', '暂停'],
  submit: ['Submit', '提交'],
  claimNext: ['Claim next', '领取下一条'],
  confirmStart: ['Confirm start', '确认开始'],
  confirmSubmit: ['Confirm submit', '确认提交'],
  startReview: ['Start submit review', '开始提交试听'],
  listenPlay: ['Play', '播放'],
  listenPause: ['Pause', '暂停'],
}
// 录音状态行文案（main-column.tsx + presentation.ts）。"Your recording" 等文案包含 "Recording"，所以只做整段相等匹配
const STATUS_TEXT = {
  recording: ['Recording', '录音中'],
  awaiting: ['Waiting for confirmations', '等待确认'],
  roundSubmitted: ['This round is submitted', '本轮已提交'],
}
const DIALOG_TITLE = {
  start: ['Ready to start recording?', '准备好开始录音了吗？'],
  submitName: ['Submit this recording?', '提交这段录音？'],
  submitReview: ['Listen and confirm submit', '试听并确认提交'],
}
const LISTEN_TEXT = {
  ready: ['Listen-back complete. You can confirm submit.', '试听已达标，可以确认提交。'],
  expired: ['Confirmation expired', '确认已失效'],
}
const SUBMIT_TEXT = {
  submitting: ['提交中…', 'Submitting…'],
  needsName: ['请为本段录音命名后再提交。', 'Name this take before submit.'],
}
const FREE_OPTION = ['No topic · name it', '不绑定题目 · 自行命名']
// 录音房间标题（header-section.tsx 的 roomTitle）；新房间只有加入成功后才显示
const ROOM_TITLE = ['Recording Room', '录音房间']
// 新房间加入失败/已关闭时的页面标题（room-entry-copy.ts）
const ROOM_ERROR = ['无法加入', 'Cannot join', '链接不可用', 'Link unavailable', '房间已关闭', 'Room closed', '你已离开房间', 'You left the room']
// 提交后的冻结/投递提示（finalize-notice.ts、use-molar-delivery.ts）
const FROZEN_HINT = ['已冻结', 'Frozen · result', '结果已冻结', 'Already frozen · result']
// 冻结提示里的成功后缀：领取人「已保存并提交」，同伴「同伴 ASR 已上传 / 本端不提交条目」
const SUBMIT_SUCCESS = [
  '已保存并提交', 'saved + submitted',
  '同伴 ASR 已上传', 'peer ASR uploaded',
  '已保存（本端不提交条目）', 'saved (this seat does not submit the item)',
  '已保存（条目已由另一方提交）', 'saved (item already submitted by the other seat)',
]
// 出现即说明提交/冻结/投递失败（finalize 自身会重试约 90 秒，只有最终失败才会显示这些提示）
const SUBMIT_FATAL = [
  /Finalize 失败/, /Finalize failed/, /无法冻结录音结果/, /Could not freeze the recording result/,
  /molar 投递失败/, /molar delivery failed/, /已跳过 molar 保存/, /molar save skipped/,
  /投递未完成/, /delivery incomplete/, /提交失败/, /submit failed/,
  /complete-session 失败/, /complete-session failed/, /没有采集上下文/, /no collection context/,
]
// 第 9 步的「无更多条目」类提示（等待页 entry-notices 卡片，或房间内领取下一条的配额提示）
const NO_MORE_ITEMS = [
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
const ROUND_ABORT_HINT = ['录音窗已关闭，本条未提交', 'Recording window closed without submitting']
// 第 9 步「领取下一条」按钮旁的提示文案（main-column.tsx nextHint，en-US / zh-CN），用于超时时定位按钮为何禁用/未生效
const CLAIM_NEXT_HINT = [
  // 配额用尽 / 暂存未上传（tone danger，优先级最高）
  '您当前的可用采集时长已用完，无法领取下一条',
  'You have used up your available collection time. You cannot claim the next item.',
  '请先上传本地暂存的录音，再领取下一条。',
  'Upload the staged recording before claiming the next item.',
  // claim next gate（resolveClaimNextGate）
  '双方在房即可确认领取下一条。',
  'Both in room — confirm to claim the next item.',
  '确认后领取下一条。',
  'Confirm to claim the next item.',
  '等待另一位采集员加入后领取',
  'Waiting for the other collector to join',
  '正在同步本轮提交结果，请稍候…',
  "Syncing this round's submit result…",
  '对方已确认，请点击领取下一条。',
  'Peer confirmed — tap to claim the next item.',
  '已确认，等待对方确认…',
  'Confirmed — waiting for peer…',
  '确认失败，请重试。',
  'Could not confirm — try again.',
  '无法确认当前账号身份，请关闭窗口后重新进入再领取。',
  "Could not resolve this account's identity — close the window and re-enter before claiming next.",
  '另一位采集员已离线，无法确认领取。请双方重新进入等待页后再试。',
  'The other collector is offline — both seats must re-enter the waiting page before claiming next.',
  // 管理员释放后 hold
  '双方就绪，确认后领取下一条。',
  'Both ready — confirm to claim the next item.',
  '正在同步领取状态，请稍候…',
  'Syncing claim status…',
]
const RECORD_WAIT_MS = 180_000 // 等「提交」按钮可用（录满最短时长）
const RECORD_HOLD_MS = 120_000 // 第 7 步开始录音后保持录制 2 分钟，再执行第 8 步提交
const SUBMIT_WAIT_MS = 240_000 // 等提交弹窗、上传、finalize、molar 投递完成（finalize 自身重试约 90 秒）
const NEXT_ITEM_WAIT_MS = 180_000 // 等双方确认领取、领取请求、下一条目房间加载
const POLL_MS = 250

async function evalInPage(actor, fn, ...args) {
  try {
    return await actor.page.evaluate(fn, ...args)
  } catch (err) {
    if (!NAVIGATION_ERROR.test(String(err?.message ?? err))) throw err
    debug(actor.name, 'navigation error during DOM poll, rebinding:', err.message)
    await settle(actor)
    return await actor.page.evaluate(fn, ...args)
  }
}

async function evaluateHandleSafe(actor, fn, ...args) {
  try {
    return await actor.page.evaluateHandle(fn, ...args)
  } catch (err) {
    if (!NAVIGATION_ERROR.test(String(err?.message ?? err))) throw err
    debug(actor.name, 'navigation error during DOM query, rebinding:', err.message)
    await settle(actor)
    return await actor.page.evaluateHandle(fn, ...args)
  }
}

// 读取页面 DOM 快照：录音房间根节点、弹窗、页面级按钮（不含弹窗内按钮）、页面级文案（不含弹窗内文案）、底层等待页
function readUI(actor) {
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
      freshRoom: !!root && root.dataset.probeOldRoom !== '1',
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

function hasExact(ui, labels) {
  return labels.some((label) => ui.texts.includes(label))
}

function dialogWith(ui, titles) {
  return ui.dialogs.find((dlg) => titles.some((title) => dlg.text.includes(title))) ?? null
}

// 页面级按钮（不含弹窗内按钮）：优先返回可用的那个
function roomButton(ui, labels) {
  const found = ui.roomButtons.filter((b) => labels.includes(b.label))
  return found.find((b) => b.enabled) ?? found[0] ?? null
}

// 录音进行中：状态行为「录音中」且暂停按钮可用（canPause 只在 phase === "recording" 时为真，倒计时期间为 false）
function isRecordingLive(ui) {
  return hasExact(ui, STATUS_TEXT.recording) && !!roomButton(ui, ROOM_BTN.pause)?.enabled
}

// 真实鼠标点击一个 ElementHandle；元素已从 DOM 移除时返回 false
async function clickElementHandle(handle) {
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
async function clickDialogButton(actor, titleLabels, buttonLabels) {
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
async function clickRoomButton(actor, labels) {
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

async function clickByLabel(actor, labels) {
  const handle = await evaluateHandleSafe(actor, (labels) => {
    const root = document.querySelector('#in-page-room-root')
    if (!root) return null
    return [...root.querySelectorAll('[aria-label]')].find((el) =>
      labels.includes(el.getAttribute('aria-label') || '') && el.getAttribute('aria-disabled') !== 'true') ?? null
  }, labels)
  return clickElementHandle(handle)
}

// 确认弹窗要求双方采集员麦克风都开着：自己席位行上的麦克风开关 aria-label 为 "Unmute microphone" / "Mute microphone"
async function ensureMicOpen(actor) {
  const deadline = Date.now() + 15_000
  let clicked = 0
  while (Date.now() < deadline) {
    const ui = await readUI(actor)
    if (!ui.root) throw new Error('开始录音：录音房间已关闭')
    if (ui.labels.includes('Mute microphone')) return
    if (ui.labels.includes('Unmute microphone')) {
      if (await clickByLabel(actor, ['Unmute microphone'])) {
        clicked += 1
        debug(actor.name, 'unmute microphone clicked')
        await sleep(500)
      }
      continue
    }
    await sleep(POLL_MS)
  }
  throw new Error(`开始录音：未能确认麦克风已开启（点了 ${clicked} 次）超时。${await dialogText(actor.page)}`)
}

// 第 7 步：等待「Ready to start recording?」弹窗并点「Confirm start」；发起方自动确认，弹窗通常不出现。
// 开始请求 30 秒内未全员确认会被服务端作废：请求消失后房间回到 idle，发起方的「开始」按钮重新可用，此时再点一次重新发起
async function confirmStartDialog(actor, { initiator = false } = {}) {
  const deadline = Date.now() + WAIT_MS
  let clicked = 0
  let lastClickAt = 0
  let lastInitiateAt = Date.now() // 上一步刚点过「开始」，先给请求一点时间落地
  let sawDialog = false
  while (Date.now() < deadline) {
    const ui = await readUI(actor)
    if (!ui.root) throw new Error('开始录音：录音房间已关闭')
    if (isRecordingLive(ui)) return
    const dlg = dialogWith(ui, DIALOG_TITLE.start)
    if (dlg) {
      sawDialog = true
      const btn = dlg.buttons.find((b) => ROOM_BTN.confirmStart.includes(b.label) && b.enabled)
      if (btn && Date.now() - lastClickAt > 1500 &&
        await clickDialogButton(actor, DIALOG_TITLE.start, ROOM_BTN.confirmStart)) {
        clicked += 1
        lastClickAt = Date.now()
        debug(actor.name, `confirm start clicked (#${clicked})`)
      }
      await sleep(POLL_MS)
      continue
    }
    // 没有开始确认弹窗：等待方（B）等弹窗出现或进入录音状态；发起方（A）弹窗被自动确认，若请求过期则重新发起
    if (initiator && Date.now() - lastInitiateAt > 8000 && roomButton(ui, ROOM_BTN.start)?.enabled) {
      if (await clickRoomButton(actor, ROOM_BTN.start)) {
        lastInitiateAt = Date.now()
        debug(actor.name, 'start clicked again after request expired')
      }
    }
    await sleep(POLL_MS)
  }
  throw new Error(`开始录音：等待确认开始弹窗或进入录音状态超时${sawDialog ? '（弹窗出现过）' : ''}。${await dialogText(actor.page)}`)
}

// 第 7 步开始录音后保持录制 2 分钟再进第 8 步：期间只轮询、不调模型；
// 等待结束校验双方页面仍显示「录音中」且暂停按钮可用，否则视为录制中断（assertion）
async function holdRecording(actors, ms) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    await sleep(Math.min(POLL_MS * 4, Math.max(0, deadline - Date.now())))
    for (const actor of actors) {
      const ui = await readUI(actor)
      try {
        if (!ui.root) throw new Error('录音房间已关闭')
        if (!isRecordingLive(ui)) throw new Error(`不再显示「录音中」或暂停按钮不可用：${ui.text.slice(-200)}`)
      } catch (err) {
        const failure = new Error(`开始录音后等待 ${Math.round(ms / 1000)}s：录音中断 assertion（${err.message}）`)
        failure.actor = actor.name
        throw failure
      }
    }
  }
}

// 第 8 步：每个席位各自操作「试听并确认提交」弹窗：点播放 → 听满要求时长 → 点「确认提交」→ 等「本轮已提交」
// 端请求 30 秒过期后弹窗保留，再点「确认提交」会重新发起（use-submit-flow.ts）；点确认后弹窗先关闭，
// 「本轮已提交」要等上传、finalize、molar 投递完成后才出现，所以弹窗消失后继续等待
async function driveSubmitSeat(actor) {
  const deadline = Date.now() + SUBMIT_WAIT_MS
  let clickedConfirm = 0
  let lastConfirmClickAt = 0
  let lastReviewClickAt = 0
  let lastPlayAt = 0
  let boundWork = false
  let typedName = false
  let lastSummary = ''
  while (Date.now() < deadline) {
    const ui = await readUI(actor)
    if (!ui.root) throw new Error('提交录音：录音房间已关闭')
    // 成功：冻结 + 投递完成，「本轮已提交」显示（同时出现「领取下一条」）
    if (hasExact(ui, STATUS_TEXT.roundSubmitted) || roomButton(ui, ROOM_BTN.claimNext)) return
    const fatal = ui.texts.find((t) => SUBMIT_FATAL.some((re) => re.test(t)))
    if (fatal) throw new Error(`提交录音：出现提交失败提示 assertion。${fatal.slice(0, 160)}`)
    const review = dialogWith(ui, DIALOG_TITLE.submitReview)
    if (review) {
      const dlgText = review.text
      const listenReady = LISTEN_TEXT.ready.some((t) => dlgText.includes(t))
      const submitting = SUBMIT_TEXT.submitting.some((t) => dlgText.includes(t))
      const listenPause = review.buttons.find((b) => ROOM_BTN.listenPause.includes(b.label) && b.enabled)
      const playBtn = review.buttons.find((b) => ROOM_BTN.listenPlay.includes(b.label) && b.enabled)
      if (!listenReady) {
        // 试听进度只在真实播放时累积（audio/listen-back.ts）；播放中等待，播完未达标再点播放
        if (playBtn && !listenPause && Date.now() - lastPlayAt > 2000) {
          if (await clickDialogButton(actor, DIALOG_TITLE.submitReview, ROOM_BTN.listenPlay)) {
            lastPlayAt = Date.now()
            debug(actor.name, 'listen-back play clicked')
          }
        }
        lastSummary = `试听未达标：${dlgText.slice(-160)}`
        await sleep(POLL_MS)
        continue
      }
      const confirmBtn = review.buttons.find((b) => ROOM_BTN.confirmSubmit.includes(b.label) && b.enabled)
      if (confirmBtn && !submitting && Date.now() - lastConfirmClickAt > 3000) {
        if (await clickDialogButton(actor, DIALOG_TITLE.submitReview, ROOM_BTN.confirmSubmit)) {
          clickedConfirm += 1
          lastConfirmClickAt = Date.now()
          debug(actor.name, `confirm submit clicked (#${clickedConfirm}, expired=${LISTEN_TEXT.expired.some((t) => dlgText.includes(t))})`)
        }
      }
      lastSummary = `试听已达标：${dlgText.slice(-160)}`
      await sleep(POLL_MS)
      continue
    }
    const nameDlg = dialogWith(ui, DIALOG_TITLE.submitName)
    if (nameDlg) {
      // 未绑定题目（自由录制）时会先弹出命名/绑定弹窗；绑定类错误时发起方也会停在这个弹窗里
      const needsName = SUBMIT_TEXT.needsName.some((t) => nameDlg.text.includes(t)) || nameDlg.inputs.length > 0
      if (needsName) {
        if (!boundWork) {
          boundWork = await pickFirstWorkOption(actor)
          if (boundWork) debug(actor.name, 'submit bind picked first work option')
        }
        if (!boundWork && !typedName) {
          typedName = await typeIntoDialogInput(actor, `probe-${Date.now().toString(36)}`)
          if (typedName) debug(actor.name, 'typed display name for free recording')
        }
      }
      if (Date.now() - lastReviewClickAt > 2500) {
        if (await clickDialogButton(actor, DIALOG_TITLE.submitName, ROOM_BTN.startReview)) {
          lastReviewClickAt = Date.now()
          debug(actor.name, 'start submit review clicked')
        }
      }
      lastSummary = `提交命名弹窗：${nameDlg.text.slice(-160)}`
      await sleep(POLL_MS)
      continue
    }
    // 没有弹窗：点过「确认提交」后弹窗已关闭，继续等上传/冻结完成（最终出现「本轮已提交」）。
    // 若端请求 30 秒过期，保留弹窗的一席会再点「确认提交」重新发起，另一席的弹窗随之重新打开并自动完成投票
    lastSummary = `等待提交弹窗/提交结果：${ui.text.slice(0, 160)}`
    await sleep(POLL_MS)
  }
  throw new Error(`提交录音：等待提交弹窗、确认提交或提交完成超时。${lastSummary}`)
}

// 命名弹窗里的「本段录音」下拉框：选第一个真实题目（跳过「自行命名」选项）；没有真实题目时点「自行命名」关闭菜单
async function pickFirstWorkOption(actor) {
  const combo = await evaluateHandleSafe(actor, () => {
    const scrim = document.querySelector('[data-testid="room-dialog-scrim"]')
    const el = scrim?.querySelector('[role="combobox"]')
    if (!el || el.getAttribute('aria-disabled') === 'true') return null
    return el
  })
  if (!(await clickElementHandle(combo))) return false
  for (let i = 0; i < 10; i++) {
    await sleep(200)
    const pick = await evaluateHandleSafe(actor, (free) => {
      return [...document.querySelectorAll('[role="menuitem"]')]
        .find((el) => !free.includes((el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim())) ?? null
    }, FREE_OPTION)
    if (await clickElementHandle(pick)) return true
    const freeItem = await evaluateHandleSafe(actor, (free) => {
      return [...document.querySelectorAll('[role="menuitem"]')]
        .find((el) => free.includes((el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim())) ?? null
    }, FREE_OPTION)
    if (await clickElementHandle(freeItem)) return false
  }
  return false
}

async function typeIntoDialogInput(actor, text) {
  const handle = await evaluateHandleSafe(actor, () => {
    const scrim = document.querySelector('[data-testid="room-dialog-scrim"]')
    return scrim?.querySelector('input') ?? null
  })
  const el = handle.asElement()
  if (!el) {
    await handle.dispose().catch(() => {})
    return false
  }
  try {
    await el.click({ clickCount: 3 })
    await actor.page.keyboard.type(text)
    return true
  } catch (err) {
    debug(actor.name, 'type into dialog failed:', String(err?.message ?? err))
    return false
  } finally {
    await el.dispose().catch(() => {})
  }
}

// 第 8 步成功条件：本轮已提交（This round is submitted）+ 冻结提示里有成功后缀且没有失败字样
function submitSeatState(ui) {
  const submitted = hasExact(ui, STATUS_TEXT.roundSubmitted) || !!roomButton(ui, ROOM_BTN.claimNext)
  const notice = ui.texts.find((t) => FROZEN_HINT.some((h) => t.includes(h))) ?? ''
  const fatal = ui.texts.find((t) => SUBMIT_FATAL.some((re) => re.test(t))) ?? ''
  const savedOk = !!notice && SUBMIT_SUCCESS.some((m) => notice.includes(m)) && !SUBMIT_FATAL.some((re) => re.test(notice))
  return { submitted, savedOk, notice: notice || fatal || '（无冻结提示）' }
}

// 第 9 步：点「领取下一条」（无确认弹窗，双方各点一次，两票齐后自动领取）→ 等新挂载的下一条目房间加载完成或「无更多条目」提示
async function claimNextSeat(actor) {
  const deadline = Date.now() + NEXT_ITEM_WAIT_MS
  let clicked = 0
  let lastClickAt = 0
  let lastSummary = ''
  while (Date.now() < deadline) {
    const ui = await readUI(actor)
    if (ui.root && ui.freshRoom) {
      // 自动领取后新挂载的下一条目录音房间：出现「Recording Room / 录音房间」标题即加载完成
      if (hasExact(ui, ROOM_TITLE)) return { outcome: 'next-room' }
      const errTitle = ROOM_ERROR.find((t) => ui.texts.includes(t))
      if (errTitle) throw new Error(`领取下一条目：下一条目房间打开失败 assertion（${errTitle}）。${ui.text.slice(0, 200)}`)
      lastSummary = `下一条目房间加载中：${ui.text.slice(0, 120)}`
      await sleep(POLL_MS)
      continue
    }
    if (!ui.root) {
      // 旧房间已关闭：等待页出现「无更多条目」类提示即成功
      const hit = NO_MORE_ITEMS.find((t) => ui.workspace.includes(t))
      if (hit) return { outcome: 'no-more', hit }
      const abortHit = ROUND_ABORT_HINT.find((t) => ui.workspace.includes(t))
      if (abortHit) throw new Error(`领取下一条目：录音房间异常关闭（本条未提交） assertion。${ui.workspace.slice(-200)}`)
      lastSummary = `旧房间已关闭，等待页：${ui.workspace.slice(-160)}`
      await sleep(POLL_MS)
      continue
    }
    // 旧房间仍在：点「领取下一条」
    const btn = roomButton(ui, ROOM_BTN.claimNext)
    if (btn) {
      if (btn.enabled && Date.now() - lastClickAt > 3000) {
        if (await clickRoomButton(actor, ROOM_BTN.claimNext)) {
          clicked += 1
          lastClickAt = Date.now()
          debug(actor.name, `claim next clicked (#${clicked})`)
        }
      } else if (!btn.enabled) {
        // 配额用尽时按钮禁用，提示在房间文案里（claimNextQuotaExhausted）
        const quotaHit = NO_MORE_ITEMS.find((t) => ui.texts.some((x) => x.includes(t)))
        if (quotaHit) return { outcome: 'no-more', hit: quotaHit }
      }
      // 提示文案放在最前，房间文本只留短尾巴，避免被 makeRecord 的 500 字截断挤掉
      const hint = CLAIM_NEXT_HINT.find((t) => ui.text.includes(t)) ?? ''
      lastSummary = `按钮 enabled=${btn.enabled}，已点击 ${clicked} 次，按钮旁提示：${hint || '（未匹配到已知文案）'}；房间文本尾部：${ui.text.slice(-80)}`
    } else {
      lastSummary = `未出现领取下一条按钮，已点击 ${clicked} 次；房间文本尾部：${ui.text.slice(-80)}`
    }
    await sleep(POLL_MS)
  }
  throw new Error(`领取下一条目：等待下一条目加载或无更多条目提示超时。${lastSummary}`)
}

// 等待页面状态。页面跳转导致 frame 失效时，重新绑定页面后再等一次
async function waitFor(actor, prompt) {
  try {
    await actor.agent.aiWaitFor(prompt, { timeoutMs: WAIT_MS })
  } catch (err) {
    if (!NAVIGATION_ERROR.test(String(err?.message ?? err))) throw err
    debug(actor.name, 'navigation error during wait, rebinding:', err.message)
    await settle(actor)
    await actor.agent.aiWaitFor(prompt, { timeoutMs: WAIT_MS })
  }
}

const NAVIGATION_ERROR = /detached Frame|frame was detached|Execution context was destroyed|context was destroyed|Target closed/i

// 等页面跳转稳定，然后检查页面对象是否还可用；不可用时换成上下文里的新页面并重建 agent
async function settle(actor) {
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

// ---------- 执行 ----------

async function main() {
  const runId = randomUUID()
  const browser = await puppeteer.launch({
    headless: !HEADED,
    defaultViewport: { width: 1440, height: 900 },
    // 前检和录音需要麦克风：自动允许权限，使用虚拟音频设备
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  })

  const records = []
  let failed = false
  const actors = {}

  try {
    actors.A = await openActor(browser, runId, 'A', requireEnv('PROBE_TOKEN_A'))
    actors.B = await openActor(browser, runId, 'B', requireEnv('PROBE_TOKEN_B'))

    for (const [i, step] of STEPS.entries()) {
      if (failed) {
        records.push(makeRecord(runId, i, step, { status: 'skipped', started_at: new Date().toISOString() }))
        continue
      }
      let startedAt = new Date().toISOString()
      let t0 = performance.now()
      const warnings = []
      const ctx = { warn: (msg) => { warnings.push(String(msg)); console.warn(`  ! ${String(msg)}`) } }
      try {
        // before 是上一步与本步之间的等待（如第 7 步后保持录制 2 分钟），不计入本步耗时
        if (step.before) {
          await step.before(actors)
          startedAt = new Date().toISOString()
          t0 = performance.now()
        }
        // 步骤可以返回 'skipped'，表示本次运行中该步骤的界面没有出现（如数据授权弹窗）
        const status = (await step.run(actors, ctx)) === 'skipped' ? 'skipped' : 'success'
        records.push(makeRecord(runId, i, step, {
          status, started_at: startedAt, duration_ms: elapsed(t0), warnings,
        }))
      } catch (err) {
        failed = true
        const duration = elapsed(t0)
        const artifact = await saveScreenshots(actors, runId, i + 1)
        records.push(makeRecord(runId, i, step, {
          status: 'fail',
          started_at: startedAt,
          duration_ms: duration,
          error_type: classify(err),
          error_msg: `[${err.actor ?? '?'}] ${String(err?.message ?? err)}`.slice(0, 500),
          artifact,
          warnings,
        }))
      }
      printProgress(records.at(-1))
    }
  } finally {
    // 流程结束后才关闭，保证进房后 A、B 一直同时在线
    for (const actor of Object.values(actors)) await actor.agent.destroy().catch(() => {})
    await browser.close().catch(() => {})
  }

  writeRecords(records)
  printSummary(runId, records)
  process.exitCode = failed ? 1 : 0
}

async function openActor(browser, runId, name, token) {
  const context = await browser.createBrowserContext() // 隔离的 cookie 和 localStorage
  const page = await context.newPage()
  await attachFakeMic(page)
  const actor = { name, token, runId, context, page, agent: createAgent(page, runId, name, 0), rebinds: 0 }
  if (DEBUG) {
    context.on('targetcreated', (t) => debug(name, 'targetcreated', t.type(), t.url()))
    context.on('targetdestroyed', (t) => debug(name, 'targetdestroyed', t.type(), t.url()))
    page.on('framedetached', (f) => debug(name, 'framedetached', f.url()))
  }
  return actor
}

function createAgent(page, runId, name, rebinds) {
  const suffix = rebinds ? `-r${rebinds}` : ''
  return new PuppeteerAgent(page, {
    reportFileName: `${runId.slice(0, 8)}-${name}${suffix}`,
    groupName: `DACT 拨测 COLLECTOR_${name}`,
  })
}

async function login({ page, token }) {
  await page.goto(BASE_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 })
  await page.evaluate((key, value) => localStorage.setItem(key, value), TOKEN_KEY, token)
  await page.goto(BASE_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 })
}

// 在某一方上执行操作，失败时标记是哪一方
async function on(actor, fn) {
  try {
    return await fn(actor)
  } catch (err) {
    if (err && typeof err === 'object') err.actor ??= actor.name
    throw err
  }
}

// 单方操作前先把它的窗口放到前台：有头模式下被遮挡的窗口截图可能失败
// （run 027a4738 第 7 步 B 报 "Unable to capture screenshot"）
async function focusOn(actor, fn) {
  await actor.page.bringToFront().catch(() => {})
  return on(actor, fn)
}

// 双方同时执行同一操作，等双方都结束后再判断成败，避免一方还在操作时就关浏览器
async function both(A, B, fn) {
  const results = await Promise.allSettled([on(A, fn), on(B, fn)])
  const rejected = results.find((r) => r.status === 'rejected')
  if (rejected) throw rejected.reason
}

// ---------- 记录 ----------

function makeRecord(runId, index, step, fields) {
  return {
    run_id: runId,
    flow: 'main',
    step_index: index + 1,
    step: step.name,
    status: fields.status,
    error_type: fields.error_type ?? null,
    duration_ms: fields.duration_ms ?? 0,
    started_at: fields.started_at,
    region: process.env.PROBE_REGION || 'local',
    browser: 'chromium',
    error_msg: fields.error_msg ?? null,
    artifact: fields.artifact ?? null,
    // 软断言告警：DOM 断言不通过时写入，不影响 status / 流程成功率
    warnings: fields.warnings?.length ? fields.warnings : null,
  }
}

// 只有 assertion 和 timeout 计入稳定性；模型服务和网络问题归 env，其余归 script
function classify(err) {
  const msg = String(err?.message ?? err)
  if (/failed to call AI model|model_not_found|AI model request failed|ECONNREFUSED|ENOTFOUND|net::ERR_/i.test(msg)) return 'env'
  if (/assert/i.test(msg)) return 'assertion'
  if (/timeout|timed out|超时/i.test(msg)) return 'timeout'
  return 'script'
}

async function saveScreenshots(actors, runId, stepIndex) {
  fs.mkdirSync(ARTIFACT_DIR, { recursive: true })
  const paths = []
  for (const actor of Object.values(actors)) {
    const file = path.join(ARTIFACT_DIR, `${runId.slice(0, 8)}-step${stepIndex}-${actor.name}.png`)
    let lastErr = null
    // 有头模式下窗口不在前台时截图可能失败（run 027a4738 "Unable to capture screenshot"）：
    // 先 bringToFront，失败后重试一次，仍失败则记下原因
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        await actor.page.bringToFront().catch(() => {})
        await actor.page.screenshot({ path: file })
        paths.push(path.relative(ROOT, file))
        lastErr = null
        break
      } catch (err) {
        lastErr = err
        if (attempt === 1) await sleep(500)
      }
    }
    if (lastErr) {
      console.warn(`[screenshot] step${stepIndex} ${actor.name} 失败：${lastErr.message}`)
      debug(actor.name, `screenshot step${stepIndex} failed:`, lastErr.message)
    }
  }
  return paths.join(',') || null
}

function writeRecords(records) {
  fs.mkdirSync(path.dirname(RECORDS_FILE), { recursive: true })
  fs.appendFileSync(RECORDS_FILE, records.map((r) => JSON.stringify(r)).join('\n') + '\n')
}

function printProgress(r) {
  const mark = { success: '✓', fail: '✘', skipped: '-' }[r.status]
  const detail = r.status === 'fail' ? `  ${r.error_type}: ${r.error_msg}` : ''
  console.log(`${mark} ${r.step_index}. ${r.step}  ${(r.duration_ms / 1000).toFixed(1)}s${detail}`)
  for (const w of r.warnings ?? []) console.log(`  ! 告警: ${w}`)
}

function printSummary(runId, records) {
  // skipped 是界面上没有出现该步（如数据授权弹窗），不算流程失败；第 2 步的软断言告警也不影响结果
  const ok = records.every((r) => r.status === 'success' || r.status === 'skipped')
  const warnCount = records.reduce((n, r) => n + (r.warnings?.length ?? 0), 0)
  console.log(`\nrun_id: ${runId}`)
  console.log(`结果: ${ok ? '流程成功' : '流程失败'}${warnCount ? `（含 ${warnCount} 条软断言告警，不计入流程结果）` : ''}`)
  console.log(`记录: ${path.relative(ROOT, RECORDS_FILE)}`)
  console.log(`报告: midscene_run/report/${runId.slice(0, 8)}-A.html, ${runId.slice(0, 8)}-B.html`)
}

// ---------- 工具 ----------

function requireEnv(name) {
  const value = process.env[name]
  if (!value) {
    console.error(`缺少环境变量 ${name}，请检查 .env`)
    process.exit(2)
  }
  return value
}

function debug(...args) {
  if (DEBUG) console.log(`[debug ${new Date().toISOString().slice(11, 19)}]`, ...args)
}

function elapsed(t0) {
  return Math.round(performance.now() - t0)
}

main().catch((err) => {
  console.error('[probe] 运行失败', err)
  process.exitCode = 1
})
