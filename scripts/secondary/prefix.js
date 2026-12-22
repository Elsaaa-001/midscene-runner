// 次流程公共前缀：主流程第 1～7 步（加入房间 → 选择批次 → 进入房间 → 确认数据授权 →
// 编辑设备信息 → 完成前检 → 开始录音）。从 scripts/probe.js 复制并独立维护，仅次流程使用。
import { WAIT_MS, POLL_MS, NAVIGATION_ERROR, debug, sleep } from './config.js'
import {
  evalInPage, evaluateHandleSafe, waitUntil, on, both, focusOn, settle, login,
} from './runtime.js'
import {
  ROOM_TITLE, ROOM_ERROR, YOU_ARE_PREFIX, ROOM_ROLE_BADGE, NO_MORE_ITEMS,
  ROOM_BTN, DIALOG_TITLE, AWAITING_CONFIRM, readUI, hasExact, roomButton, isRecordingLive,
  clickElementHandle, clickDialogButton, clickRoomButton, clickByLabel,
  findButton, clickButton, dialogOpen, dialogWith,
} from './dom.js'

// ---------- 第 1～5 步文案与常量 ----------
const SEAT_ROLE = { A: ['Collector A', '采集员 A'], B: ['Collector B', '采集员 B'] }
const SELF_BADGE = ['Me', '我']
const SEAT_ONLINE_SUFFIX = [' · online', ' · 在线']
const ENTER_ROOM_BTN = ['Enter room', '进入房间']
const CLAIM_SCOPE_LABEL = ['Claim scope', '领取范围']
const CLAIM_SCOPE_HINT = ['themes can be claimed in this scope', '当前范围可领取']
const CLAIM_SCOPE_OUTDATED = ['Claim scope cannot be changed', '领取范围暂不可改']
const SCOPE_UNSELECTED = ['Not selected', '未选择']
// 领取范围固定选「全部数据 / All data」：范围内可领主题最多（实测 499 个），
// 避免单个批次条目被连续运行跑完后出现「This batch has no items left」
const SCOPE_ALL_DATA = ['All data', '全部数据']
const SETUP_TITLE = ['Recording setup', '录音设置']
const SETUP_EDIT_BTN = ['Edit', '编辑']
const SETUP_PRIMARY_BTN = ['Continue', '继续', 'Save', '保存']
const SETUP_LEAVE_BTN = ['Leave room', '离开房间']
const SETUP_FIELD = { language: ['Recording language', '录制语言'], mic: ['Microphone', '麦克风'] }
const SETUP_PLACEHOLDER = { language: ['Select language', '选择语言'], mic: ['Select a microphone', '选择麦克风'] }
const SETUP_SUMMARY_KEY = { language: ['Language', '语言'], device: ['Device', '设备'] }
const NOT_PROVIDED = ['Not provided yet', '尚未填写']
const SETUP_DIALOG_WAIT_MS = 30_000
const SETUP_SELECT_WAIT_MS = 45_000
const SETUP_SAVE_WAIT_MS = 60_000
const QUOTA_EXHAUSTED = ['已用完', 'used up']

// ---------- 第 1 步：加入房间 ----------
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

// 可加入房间列表（member-home/my-room-panel.tsx）：每行 [data-testid="member-join-row-<room_id>"]，
// 按钮 [data-testid="member-enter-<room_id>"]。行内「Open seats」列给出空位数，
// 双采集员要进同一间房，只有 2 空位的房间才能两人都进去
function joinStateInPage() {
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim()
  const workspace = !!document.querySelector('[data-testid="task-room-workspace"]')
  const list = document.querySelector('[data-testid="member-home-my-room"]')
  const ids = []
  const rows = []
  if (list) {
    for (const el of list.querySelectorAll('[data-testid^="member-enter-"]')) {
      const btn = el.matches('[role="button"]') ? el : (el.querySelector('[role="button"]') || el)
      const id = (el.getAttribute('data-testid') || '').slice('member-enter-'.length)
      if (!id) continue
      const enabled = btn.getAttribute('aria-disabled') !== 'true'
      if (enabled) ids.push(id)
      // 从所在行里找空位数：行文本形如「Collection room 5 Southeast Asia — 2 Enter」，
      // 取 Enter 之前最后一个独立数字
      const row = el.closest('[data-testid^="member-join-row-"]') ?? el.parentElement?.parentElement
      let openSeats = null
      if (row) {
        const cells = [...row.querySelectorAll('*')]
          .filter((e) => e.children.length === 0)
          .map((e) => norm(e.textContent))
          .filter(Boolean)
        for (const c of cells) {
          if (/^[0-9]+$/.test(c)) openSeats = Number(c)
        }
      }
      rows.push({ id, enabled, openSeats, rowText: row ? norm(row.innerText).slice(0, 120) : '' })
    }
  }
  return {
    workspace,
    list: !!list,
    ids,
    rows,
    listText: list ? norm(list.innerText).slice(0, 400) : '',
    bodyText: norm(document.body.innerText).slice(0, 300),
  }
}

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
  if (!last.ids.length && exhausted) throw new Error(`加入房间：可用采集时长已用完，无法加入房间 assertion（${exhausted}）。${last.listText.slice(0, 200)}`)
  // 两位采集员要进同一间房，所以只挑「2 个空位」的房间：
  // 只剩 1 个空位的房间另一方进不来（另一席被他人占着，可能是 offline (seat held)）
  const twoOpen = last.rows.find((r) => r.openSeats === 2 && r.enabled)
  if (twoOpen) return twoOpen.id
  const anyOpen = last.rows.find((r) => r.enabled)
  if (anyOpen) {
    debug('A', `没有 2 空位房间，退而选 ${anyOpen.id}（空位=${anyOpen.openSeats}）`)
    return anyOpen.id
  }
  return last.ids[0]
}

// preferredRoomId 由 B 选定。A、B 必须进同一间房，所以指定了房间时只认这一间，
// 绝不回退到自己列表里的第一个：两人列表不同（满席房间不出现在无空位一方的列表里），
// 回退会导致两人各进一间房（run 154ad57f：A 进了 Collection room 2，B 的列表里没有它）
async function joinSeatIfNeeded(actor, preferredRoomId) {
  let last = await evalInPage(actor, joinStateInPage)
  if (last.workspace) return
  const pick = () => {
    const state = last
    if (preferredRoomId) return state.ids.includes(preferredRoomId) ? preferredRoomId : null
    return state.ids[0]
  }
  try {
    await waitUntil(actor, async () => {
      last = await evalInPage(actor, joinStateInPage)
      if (last.workspace) return 'seated'
      const id = pick()
      return id ? 'ready' : null
    }, WAIT_MS, '加入房间：等待可加入房间列表中目标房间的 Enter 按钮超时', 1000)
  } catch (err) {
    if (preferredRoomId && !last.ids.includes(preferredRoomId)) {
      err.message = `加入房间：目标房间 ${preferredRoomId} 不在本账号的可加入列表里 assertion` +
        `（可加入=${JSON.stringify(last.ids)}）。另一方可能已占到别的房间，或该房间已满席。${last.listText.slice(0, 200)}`
    }
    throw err
  }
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

// ---------- 第 2 步：选择批次 ----------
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

// ---------- 第 3 步：进入房间 ----------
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

async function clickEnterRoom(actor) {
  const ENTER_BLOCKED = [...NO_MORE_ITEMS, 'No recording permission', '暂无录音权限']
  const deadline = Date.now() + WAIT_MS
  let last = null
  let clickedOnce = false
  while (Date.now() < deadline) {
    last = await evalInPage(actor, enterRoomInPage)
    if (!last.panel) {
      if (clickedOnce) return
      await sleep(POLL_MS)
      continue
    }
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
        clickedOnce = true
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

// ---------- 第 5 步：编辑设备信息 ----------
function setupDialog(ui) {
  return ui.dialogs.find((dlg) => SETUP_TITLE.some((t) => dlg.text.startsWith(t))) ?? null
}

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
  throw new Error(`编辑设备信息：等待「Recording setup / 录音设置」弹窗打开超时（点了 Edit=${clickedEdit}）。房间文本=${(lastUi?.text ?? '').slice(0, 200)}`)
}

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

async function pickSetupSelect(actor, field) {
  const fieldLabels = SETUP_FIELD[field]
  const placeholders = SETUP_PLACEHOLDER[field]
  const deadline = Date.now() + SETUP_SELECT_WAIT_MS
  let last = null
  let lastComboClickAt = 0
  while (Date.now() < deadline) {
    last = await evalInPage(actor, setupFieldInPage, SETUP_TITLE, fieldLabels, false)
    if (!last.scrim) throw new Error(`编辑设备信息：设置弹窗已关闭，无法选择 ${fieldLabels[0]} 超时`)
    const value = last.value
    if (value && !placeholders.includes(value)) return
    if (!last.hasField || !last.hasCombobox || last.disabled) {
      await sleep(POLL_MS)
      continue
    }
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

async function submitSetupDialog(actor) {
  const deadline = Date.now() + SETUP_SAVE_WAIT_MS
  let last = null
  while (Date.now() < deadline) {
    last = await evalInPage(actor, setupPrimaryInPage, SETUP_TITLE, SETUP_PRIMARY_BTN, false)
    if (!last.scrim) return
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
  throw new Error(`编辑设备信息：等待设置弹窗主按钮（Continue / Save）可用超时。按钮=${JSON.stringify(last?.buttons ?? [])}`)
}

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

async function waitSetupSaved(actor) {
  const deadline = Date.now() + SETUP_SAVE_WAIT_MS
  let last = null
  while (Date.now() < deadline) {
    const ui = await readUI(actor)
    if (!ui.root) throw new Error('编辑设备信息：录音房间已关闭')
    const dialogStillOpen = !!setupDialog(ui)
    const summary = await evalInPage(actor, readSetupSummaryInPage, SETUP_SUMMARY_KEY)
    last = { dialogOpen: dialogStillOpen, summary }
    const summaryOk = ['language', 'device'].every((k) => summary[k] && !NOT_PROVIDED.includes(summary[k]))
    if (!dialogStillOpen && summaryOk) return
    await sleep(POLL_MS)
  }
  throw new Error(`编辑设备信息：保存后设置弹窗未关闭或左侧摘要未显示 Language / Device 超时。弹窗仍打开=${last?.dialogOpen} 摘要=${JSON.stringify(last?.summary ?? {})}`)
}

// ---------- 第 6 步：完成前检 ----------
const PREFLIGHT_TEXT = {
  entry: ['Connect audio and finish preflight', 'Re-run checks', '连接音频并完成前检', '重新检测'],
  connect: ['Connect microphone', '连接麦克风'],
  next: ['Next', '下一步'],
  voiceStart: ['Start check', '开始检测'],
  leakStart: ['Capture leak test', 'Capture again', '开始串音采集', '重新采集'],
  submit: ['Submit device precheck', '提交设备检测'],
}
const VOICE_ATTEMPTS = 2

async function runPreflight(actor) {
  const { page } = actor
  const T = PREFLIGHT_TEXT
  await page.bringToFront()
  await setMicModeFor(actor, 'quiet')

  if (!(await dialogOpen(page))) {
    await clickButton(actor, T.entry, 'page')
    await waitUntil(actor, () => dialogOpen(page), 15_000, '前检弹窗打开超时')
  }

  if (!(await findButton(page, T.voiceStart))) {
    if (await findButton(page, T.connect, true)) await clickButton(actor, T.connect)
    await waitUntil(actor, () => findButton(page, T.next, true), 30_000, '1 · Mic：连接麦克风超时')
    await clickButton(actor, T.next)
    await waitUntil(actor, () => findButton(page, T.voiceStart), 10_000, '1 · Mic：点击 Next 后进入 2 · Voice 超时')
  }

  for (let attempt = 1; ; attempt++) {
    await waitUntil(actor, () => findButton(page, T.voiceStart, true), 15_000, '2 · Voice：Start check 可用超时')
    await setMicModeFor(actor, 'guided')
    await clickButton(actor, T.voiceStart)
    await sleep(5000)
    const passed = await waitUntil(actor, async () => {
      if (await findButton(page, T.next, true)) return 'pass'
      if (await findButton(page, T.voiceStart, true)) return 'fail'
      return null
    }, 60_000, '2 · Voice：语音检测超时')
    await setMicModeFor(actor, 'quiet')
    if (passed === 'pass') break
    if (attempt >= VOICE_ATTEMPTS) throw new Error('2 · Voice：语音检测未通过 assertion')
    debug(actor.name, `voice check failed, retry ${attempt}`)
  }
  await clickButton(actor, T.next)

  await waitUntil(actor, () => findButton(page, T.leakStart, true), 10_000, '2 · Voice：点击 Next 后进入 3 · Leak 超时')
  await clickButton(actor, T.leakStart)
  await waitUntil(actor, () => findButton(page, T.submit, true), 30_000, '3 · Leak：泄漏检测未通过或超时')
  await clickButton(actor, T.submit)
  await waitUntil(actor, async () => !(await dialogOpen(page)), 30_000, '提交前检后弹窗关闭超时')
  debug(actor.name, 'preflight submitted')
}

// 虚拟麦克风控制（延迟导入，避免顶层改 module 状态）
let fakeMic = null
async function setMicModeFor(actor, mode) {
  if (!fakeMic) fakeMic = await import('../fake-mic.js')
  await fakeMic.setMicMode(actor.page, mode)
}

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

// ---------- 第 7 步：开始录音 ----------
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
  throw new Error(`开始录音：未能确认麦克风已开启（点了 ${clicked} 次）超时`)
}

async function confirmStartDialog(actor, { initiator = false, viaReRecord = false } = {}) {
  const deadline = Date.now() + WAIT_MS
  let clicked = 0
  let lastClickAt = 0
  let lastInitiateAt = Date.now()
  let lastDiscardAt = 0
  let sawDialog = false
  while (Date.now() < deadline) {
    const ui = await readUI(actor)
    if (!ui.root) throw new Error('开始录音：录音房间已关闭')
    if (isRecordingLive(ui)) return
    // 经重录开始新一轮时，对方会先收到「丢弃本轮并重新录制？」确认
    if (viaReRecord) {
      const discard = dialogWith(ui, DIALOG_TITLE.reRecord)
      if (discard) {
        sawDialog = true
        const ok = discard.buttons.find((b) => [...ROOM_BTN.confirm, ...ROOM_BTN.approve].includes(b.label) && b.enabled)
        if (ok && Date.now() - lastDiscardAt > 1500 &&
          await clickDialogButton(actor, DIALOG_TITLE.reRecord, [...ROOM_BTN.confirm, ...ROOM_BTN.approve])) {
          lastDiscardAt = Date.now()
          debug(actor.name, 'confirm discard-this-round clicked (start via re-record)')
        }
        await sleep(POLL_MS)
        continue
      }
    }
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
    // 请求已发出、正在等对方确认（发起方被自动确认、不弹窗）：只等，不重复发起
    if (AWAITING_CONFIRM.some((t) => ui.text.includes(t))) {
      await sleep(POLL_MS)
      continue
    }
    if (initiator && Date.now() - lastInitiateAt > 8000 && roomButton(ui, ROOM_BTN.start)?.enabled) {
      if (await clickRoomButton(actor, ROOM_BTN.start)) {
        lastInitiateAt = Date.now()
        debug(actor.name, 'start clicked again after request expired')
      }
    }
    await sleep(POLL_MS)
  }
  throw new Error(`开始录音：等待确认开始弹窗或进入录音状态超时${sawDialog ? '（弹窗出现过）' : ''}`)
}

// ---------- 前缀步骤（与主流程第 1～7 步一致） ----------
export const PREFIX_STEPS = [
  {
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
    // 领取范围固定选「全部数据 / All data」，避免单批次条目被跑完。
    // 下拉框没有 testID / role，操作仍由模型完成；断言为 DOM 软断言
    name: '选择批次',
    run: ({ A, B }, ctx) => both(A, B, async (actor) => {
      const already = await checkClaimScope(actor).catch(() => null)
      if (already?.ok && SCOPE_ALL_DATA.includes(already.scope.label)) {
        debug(actor.name, 'claim scope already All data, skip')
        return
      }
      await actor.agent.aiAct('点击"领取范围"（Claim scope）下拉框，在选项中选择"全部数据"或"All data"。如果没有这个选项，就选择第一个可用的批次')
      try {
        const { ok, scope } = await checkClaimScope(actor)
        if (!ok) ctx.warn(`[${actor.name}] 领取范围未显示批次名称（DOM 断言未通过，不计入流程失败）：${JSON.stringify(scope)}`)
        else if (!SCOPE_ALL_DATA.includes(scope.label)) ctx.warn(`[${actor.name}] 领取范围为「${scope.label}」而非「全部数据 / All data」（软断言，不计入流程失败）`)
      } catch (err) {
        ctx.warn(`[${actor.name}] 领取范围 DOM 断言异常（不计入流程失败）：${String(err?.message ?? err)}`)
      }
    }),
  },
  {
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
    name: '完成前检',
    run: async ({ A, B }, ctx) => {
      await on(A, runPreflight)
      await on(B, runPreflight)
      for (const actor of [A, B]) {
        await focusOn(actor, async () => {
          await waitBothAudioReady(actor)
          // 往报告里存一张截图；无头模式下 bringToFront 不生效时截图会失败，
          // 这只影响报告可读性，不代表前检失败，降级为告警
          try {
            await actor.agent.recordToReport('完成前检', { content: '两位采集员音频图标已变绿，开始录音按钮可用' })
          } catch (err) {
            ctx.warn(`[${actor.name}] 前检截图写入报告失败（不计入流程失败）：${String(err?.message ?? err)}`)
          }
        })
      }
    },
  },
  {
    name: '开始录音',
    run: async ({ A, B }, ctx) => {
      await setMicModeFor(A, 'speech')
      await setMicModeFor(B, 'speech')
      await both(A, B, ensureMicOpen)
      // 房间可能带着上一轮未收尾的状态（例如上次运行在重录过程中断）：此时页面上没有「开始」按钮，
      // 只有「重录」可用——新一轮要走重录发起，不是「开始」。先判断走哪条路径
      let via = null
      await focusOn(A, async (a) => {
        let lastUi = null
        try {
          via = await waitUntil(a, async () => {
            lastUi = await readUI(a)
            if (!lastUi.root) throw new Error('开始录音：录音房间已关闭')
            if (roomButton(lastUi, ROOM_BTN.start)?.enabled) return 'start'
            // 没有可用的「开始」但「重录」可用：本轮已存在未完成的录音，用重录开始新一轮
            if (!roomButton(lastUi, ROOM_BTN.start) && roomButton(lastUi, ROOM_BTN.reRecord)?.enabled) return 'rerecord'
            return null
          }, 30_000, '开始录音：开始按钮可用超时', POLL_MS)
        } catch (err) {
          const pending = AWAITING_CONFIRM.find((t) => (lastUi?.text ?? '').includes(t))
          const inProgress = ['The current item is in progress', '当前条目进行中'].find((t) => (lastUi?.workspace ?? '').includes(t))
          err.message = `${err.message} 房间按钮=${JSON.stringify(lastUi?.roomButtons ?? [])}` +
            `${pending ? ` 房间仍在等待确认（${pending}），可能是上一轮运行中断的残留状态` : ''}` +
            `${inProgress ? ` 等待页提示「${inProgress}」` : ''} 房间文本=${(lastUi?.text ?? '').slice(-200)}`
          throw err
        }
        const labels = via === 'start' ? ROOM_BTN.start : ROOM_BTN.reRecord
        if (!(await clickRoomButton(a, labels))) throw new Error(`开始录音：点击${via === 'start' ? '开始' : '重录'}按钮失败（元素已消失）超时`)
        debug(a.name, `recording initiated via ${via}`)
      })
      if (via === 'rerecord') ctx.warn(`房间带有上一轮未完成的录音，本轮通过「重录」开始（不计入流程失败）`)
      await both(A, B, (actor) => confirmStartDialog(actor, { initiator: actor.name === 'A', viaReRecord: via === 'rerecord' }))
    },
  },
]

async function waitFor(actor, prompt) {
  try {
    await actor.agent.aiWaitFor(prompt, { timeoutMs: WAIT_MS })
  } catch (err) {
    if (!NAVIGATION_ERROR.test(String(err?.message ?? err))) throw err
    await settle(actor)
    await actor.agent.aiWaitFor(prompt, { timeoutMs: WAIT_MS })
  }
}
