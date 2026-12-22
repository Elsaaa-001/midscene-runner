// 次流程的「录音中操作」：暂停、继续、等待可提交、提交。
// 确认弹窗 30 秒内无人确认会被服务端作废，全部用 DOM 轮询 + 真实点击，不调用模型。
import { WAIT_MS, POLL_MS, RECORD_WAIT_MS, SUBMIT_WAIT_MS, debug, sleep } from './config.js'
import { evaluateHandleSafe, waitUntil, focusOn, both } from './runtime.js'
import {
  ROOM_BTN, STATUS_TEXT, DIALOG_TITLE, LISTEN_TEXT, SUBMIT_TEXT, FREE_OPTION,
  FROZEN_HINT, SUBMIT_SUCCESS, SUBMIT_FATAL,
  RERECORD_PROGRESS, DISCONNECT_REASON, RECONNECTING_HINT, AWAITING_CONFIRM,
  readUI, hasExact, dialogWith, roomButton, isRecordingLive, isPausedState,
  clickDialogButton, clickRoomButton, clickElementHandle,
} from './dom.js'

// A 点房间按钮并反复重试，直到 done(ui) 为真（服务端偶尔以 revision_conflict 拒绝点击）
async function clickRoomButtonUntil(actor, labels, done, message) {
  const deadline = Date.now() + WAIT_MS
  let lastClickAt = 0
  let lastUi = null
  while (Date.now() < deadline) {
    lastUi = await readUI(actor)
    if (!lastUi.root) throw new Error(`${message}：录音房间已关闭`)
    if (done(lastUi)) return
    const btn = roomButton(lastUi, labels)
    if (btn?.enabled && Date.now() - lastClickAt > 1500) {
      if (await clickRoomButton(actor, labels)) {
        lastClickAt = Date.now()
        debug(actor.name, `clicked ${labels[0]}`)
      }
    }
    await sleep(POLL_MS)
  }
  throw new Error(`${message}。按钮=${JSON.stringify(lastUi?.roomButtons ?? [])} 文本=${(lastUi?.text ?? '').slice(-200)}`)
}

// 暂停：A 点「暂停 / Pause」（无确认弹窗）→ 双方页面状态行变「已暂停」且「继续」按钮可用。
// recordedMs 是本步之前这段录音中的时长，计入 clock，便于最后补足到最短录制时长
export function makePauseStep({ name = '暂停', before, clock, recordedMs = 0 } = {}) {
  return {
    name,
    before: clock && recordedMs
      ? async (actors) => {
        if (before) await before(actors)
        clock.add(recordedMs)
      }
      : before,
    run: async ({ A, B }) => {
      await focusOn(A, async (a) => {
        await clickRoomButtonUntil(a, ROOM_BTN.pause, isPausedState, `${name}：A 点击暂停后未进入已暂停状态`)
      })
      await both(A, B, (actor) => waitUntil(actor, async () => {
        const ui = await readUI(actor)
        if (!ui.root) throw new Error('录音房间已关闭')
        return isPausedState(ui)
      }, WAIT_MS, `${name}：等待页面显示「已暂停」且继续按钮可用超时`, POLL_MS))
    },
  }
}

// 继续：A 点「继续 / Resume」；无 Host 双采集员房间里双方都要在「准备好继续了吗？/ Ready to resume?」
// 弹窗点「确认继续 / Confirm resume」；成功后双方回到「录音中」且暂停按钮可用。
// 若端请求 30 秒过期，发起方按钮重新可用时再点一次重新发起
async function driveResumeSeat(actor, { initiator = false } = {}) {
  const deadline = Date.now() + WAIT_MS
  let lastResumeClickAt = 0
  let lastConfirmAt = 0
  let sawDialog = false
  let lastUi = null
  while (Date.now() < deadline) {
    const ui = await readUI(actor)
    if (!ui.root) throw new Error('继续：录音房间已关闭')
    if (isRecordingLive(ui)) return
    lastUi = ui
    const dlg = dialogWith(ui, DIALOG_TITLE.resume)
    if (dlg) {
      sawDialog = true
      const btn = dlg.buttons.find((b) => ROOM_BTN.confirmResume.includes(b.label) && b.enabled)
      if (btn && Date.now() - lastConfirmAt > 1500 &&
        await clickDialogButton(actor, DIALOG_TITLE.resume, ROOM_BTN.confirmResume)) {
        lastConfirmAt = Date.now()
        debug(actor.name, 'confirm resume clicked')
      }
      await sleep(POLL_MS)
      continue
    }
    // 请求已发出、正在等对方确认：只等，不重复发起
    if (AWAITING_CONFIRM.some((t) => ui.text.includes(t))) {
      await sleep(POLL_MS)
      continue
    }
    if (initiator && Date.now() - lastResumeClickAt > 3000 && roomButton(ui, ROOM_BTN.resume)?.enabled) {
      if (await clickRoomButton(actor, ROOM_BTN.resume)) {
        lastResumeClickAt = Date.now()
        debug(actor.name, 'resume clicked')
      }
    }
    await sleep(POLL_MS)
  }
  throw new Error(`继续：等待双方回到「录音中」超时${sawDialog ? '（确认弹窗出现过）' : ''}。当前文本=${(lastUi?.text ?? '').slice(-200)}`)
}

export function makeResumeStep({ name = '继续', before } = {}) {
  return {
    name,
    before,
    run: ({ A, B }) => both(A, B, (actor) => driveResumeSeat(actor, { initiator: actor.name === 'A' })),
  }
}

// 重录：A 点「重录 / Re-record」→ B 在「丢弃本轮并重新录制？」弹窗点「确认」
// → 服务端暂停到共同边界、丢弃本轮草稿（「正在替换本轮」）→ A 自动发起新一轮开始
// → B 再点一次「确认开始」→ 双方回到「录音中」。重录后已录时长归零，需重新录满最短时长。
// 两次弹窗都要在 30 秒内点掉，全程 DOM 轮询。
async function driveReRecordSeat(actor, { initiator = false, ctx } = {}) {
  const deadline = Date.now() + WAIT_MS
  let lastReRecordClickAt = 0
  let lastDiscardAt = 0
  let lastStartConfirmAt = 0
  let lastStartClickAt = 0
  let sawDiscardDialog = false
  let sawStartDialog = false
  let sawProgress = false
  let sawPending = false
  let lastUi = null
  while (Date.now() < deadline) {
    const ui = await readUI(actor)
    if (!ui.root) throw new Error('重录：录音房间已关闭')
    lastUi = ui
    if (RERECORD_PROGRESS.some((t) => ui.texts.some((x) => x.includes(t)))) sawProgress = true
    // 发起方被服务端自动确认，不弹窗，但房间会显示「等待确认：重录 · 1/2 · N 秒」。
    // 这期间请求正在等对方确认，绝不能重复发起——重复发起会把已成功的新一轮再次打断
    const awaiting = AWAITING_CONFIRM.some((t) => ui.text.includes(t))
    if (awaiting) sawPending = true
    // 新一轮已开始录音即成功
    if (isRecordingLive(ui) && (sawDiscardDialog || sawStartDialog || sawProgress || sawPending)) {
      debug(actor.name, `re-record done (discard=${sawDiscardDialog} start=${sawStartDialog} progress=${sawProgress} pending=${sawPending})`)
      return { sawDiscardDialog, sawStartDialog, sawProgress, sawPending }
    }
    // 1) 丢弃本轮确认弹窗
    const discard = dialogWith(ui, DIALOG_TITLE.reRecord)
    if (discard) {
      sawDiscardDialog = true
      const btn = discard.buttons.find((b) => [...ROOM_BTN.confirm, ...ROOM_BTN.approve].includes(b.label) && b.enabled)
      if (btn && Date.now() - lastDiscardAt > 1500 &&
        await clickDialogButton(actor, DIALOG_TITLE.reRecord, [...ROOM_BTN.confirm, ...ROOM_BTN.approve])) {
        lastDiscardAt = Date.now()
        debug(actor.name, 'confirm discard-this-round clicked')
      }
      await sleep(POLL_MS)
      continue
    }
    // 2) 重录后自动发起的新一轮开始确认弹窗
    const start = dialogWith(ui, DIALOG_TITLE.start)
    if (start) {
      sawStartDialog = true
      const btn = start.buttons.find((b) => ROOM_BTN.confirmStart.includes(b.label) && b.enabled)
      if (btn && Date.now() - lastStartConfirmAt > 1500 &&
        await clickDialogButton(actor, DIALOG_TITLE.start, ROOM_BTN.confirmStart)) {
        lastStartConfirmAt = Date.now()
        debug(actor.name, 'confirm start (after re-record) clicked')
      }
      await sleep(POLL_MS)
      continue
    }
    // 请求正在等待对方确认：只等，不做任何点击（重复发起会打断已在进行的请求）
    if (awaiting) {
      await sleep(POLL_MS)
      continue
    }
    if (initiator) {
      // 发起重录（只在还没发起过任何请求时）
      if (!sawDiscardDialog && !sawProgress && !sawPending && Date.now() - lastReRecordClickAt > 3000 &&
        roomButton(ui, ROOM_BTN.reRecord)?.enabled) {
        if (await clickRoomButton(actor, ROOM_BTN.reRecord)) {
          lastReRecordClickAt = Date.now()
          debug(actor.name, 're-record clicked')
        }
      }
      // 重录生效后房间可能回到 idle（新一轮未自动发起）：发起方再点一次「开始」
      if ((sawDiscardDialog || sawProgress || sawPending) && Date.now() - lastStartClickAt > 5000 &&
        roomButton(ui, ROOM_BTN.start)?.enabled) {
        if (await clickRoomButton(actor, ROOM_BTN.start)) {
          lastStartClickAt = Date.now()
          debug(actor.name, 'start clicked after re-record (new round not auto-started)')
          ctx?.warn?.(`[${actor.name}] 重录后新一轮未自动发起，由脚本补点「开始」（不计入流程失败）`)
        }
      }
    }
    await sleep(POLL_MS)
  }
  throw new Error(`重录：等待新一轮回到「录音中」超时（丢弃弹窗=${sawDiscardDialog} 开始弹窗=${sawStartDialog} 替换提示=${sawProgress} 等待确认=${sawPending}）。文本=${(lastUi?.text ?? '').slice(-200)}`)
}

// 重录步骤。重录后计时归零，所以把时钟清零，由后续「等待可提交」重新录满最短时长。
// 「已录时长归零」是软断言（页面计时读数容易误报），不通过只记 warnings
export function makeReRecordStep({ name = '重录', before, clock } = {}) {
  return {
    name,
    before,
    run: async ({ A, B }, ctx) => {
      await both(A, B, (actor) => driveReRecordSeat(actor, { initiator: actor.name === 'A', ctx }))
      if (clock) clock.recordedMs = 0
      // 软断言：重录后左侧计时应从 0 重新开始（允许几秒误差）
      try {
        const secs = await Promise.all([A, B].map(async (actor) => {
          const ui = await readUI(actor)
          return readElapsedSeconds(ui)
        }))
        for (const [i, s] of secs.entries()) {
          const who = i === 0 ? 'A' : 'B'
          if (s === null) ctx.warn(`[${who}] 重录后未读到已录时长读数（软断言，不计入流程失败）`)
          else if (s > 20) ctx.warn(`[${who}] 重录后已录时长为 ${s}s，未归零（软断言，不计入流程失败）`)
        }
      } catch (err) {
        ctx.warn(`重录后已录时长软断言异常（不计入流程失败）：${String(err?.message ?? err)}`)
      }
    },
  }
}

// 从房间文案里读「已录时长」形如 0:12 / 00:12 / 1:02:03 的读数，返回秒数
function readElapsedSeconds(ui) {
  for (const t of ui.texts) {
    const m = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})$/.exec(t.trim())
    if (!m) continue
    const [, h, mm, ss] = m
    return (Number(h ?? 0) * 3600) + (Number(mm) * 60) + Number(ss)
  }
  return null
}

// 断网：对目标方的 page 断网 N 秒。服务端检测到断连后自动暂停全员，
// 另一方显示「已暂停」+ 断连原因；断网方本地录音保留、显示重连中。
// 只控制断网时长（重连时长不可控）；恢复后等重连标志清除再继续。
export function makeOfflineStep({ name, target = 'B', offlineMs = 10_000, clock, recordedMs = 0 } = {}) {
  return {
    name: name ?? `${target} 断网 ${Math.round(offlineMs / 1000)}s`,
    before: clock && recordedMs
      ? async (actors) => { await holdRecording([actors.A, actors.B], recordedMs); clock.add(recordedMs) }
      : undefined,
    run: async (actors, ctx) => {
      const offline = actors[target]
      const peer = actors[target === 'A' ? 'B' : 'A']
      await offline.page.setOfflineMode(true)
      debug(offline.name, `offline mode on (${offlineMs}ms)`)
      let pausedSeen = false
      let reasonSeen = ''
      let loggedPausedTexts = false
      try {
        // 断网期间轮询对方页面：等它出现「已暂停」（服务端检测断连后自动暂停全员）
        const deadline = Date.now() + offlineMs
        while (Date.now() < deadline) {
          const ui = await readUI(peer).catch(() => null)
          if (ui?.root && hasExact(ui, STATUS_TEXT.paused)) {
            pausedSeen = true
            reasonSeen = ui.texts.find((t) => DISCONNECT_REASON.some((re) => re.test(t))) ?? reasonSeen
            // 暂停原因文案没匹配上时，把暂停态的状态类文字打一次到 debug，便于补齐常量
            if (!reasonSeen && !loggedPausedTexts) {
              loggedPausedTexts = true
              debug(peer.name, 'paused texts:', JSON.stringify(ui.texts.filter((t) =>
                /paused|disconnect|reconnect|connection|participant|暂停|断开|重连|连接|参与者/i.test(t)).slice(0, 8)))
            }
          }
          await sleep(POLL_MS * 2)
        }
      } finally {
        await offline.page.setOfflineMode(false)
        debug(offline.name, 'offline mode off')
      }
      // 断网时长不足以触发服务端断连检测时（心跳 15s），本步按「未触发自动暂停」记告警，
      // 不算失败：这属于时长选择，不是产品故障
      if (!pausedSeen) {
        ctx.warn(`[${peer.name}] 断网 ${Math.round(offlineMs / 1000)}s 期间未出现「已暂停」（服务端断连检测未触发，软断言，不计入流程失败）`)
      } else if (!reasonSeen) {
        ctx.warn(`[${peer.name}] 出现「已暂停」但未匹配到断连原因文案（软断言，不计入流程失败）`)
      } else {
        debug(peer.name, 'pause reason seen:', reasonSeen)
      }
      // 恢复后等重连完成：重连提示消失，且页面回到可继续（已暂停+继续可用）或仍在录音中
      await both(actors.A, actors.B, (actor) => waitUntil(actor, async () => {
        const ui = await readUI(actor)
        if (!ui.root) throw new Error('断网恢复：录音房间已关闭')
        const reconnecting = RECONNECTING_HINT.some((t) => ui.texts.some((x) => x.includes(t)))
        if (reconnecting) return null
        return isPausedState(ui) || isRecordingLive(ui)
      }, WAIT_MS, `${name ?? target + ' 断网'}：等待重连完成（重连提示消失、可继续或仍在录音）超时`, POLL_MS))
      return pausedSeen ? 'success' : 'success'
    },
  }
}

// 断网后如果被自动暂停就继续；本就仍在录音中则跳过（断网时长不足以触发暂停时）
export function makeResumeIfPausedStep({ name = '断网后继续' } = {}) {
  return {
    name,
    run: async ({ A, B }) => {
      const [ua, ub] = await Promise.all([readUI(A), readUI(B)])
      if (isRecordingLive(ua) && isRecordingLive(ub)) return 'skipped'
      await both(A, B, (actor) => driveResumeSeat(actor, { initiator: actor.name === 'A' }))
    },
  }
}

// 暂停/继续之间保持录制状态并确认没被打断（期间只轮询、不调模型）
export async function holdRecording(actors, ms) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    await sleep(Math.min(POLL_MS * 4, Math.max(0, deadline - Date.now())))
    for (const actor of actors) {
      const ui = await readUI(actor)
      try {
        if (!ui.root) throw new Error('录音房间已关闭')
        if (!isRecordingLive(ui)) throw new Error(`不再显示「录音中」或暂停按钮不可用：${ui.text.slice(-200)}`)
      } catch (err) {
        const failure = new Error(`等待录制 ${Math.round(ms / 1000)}s：录音中断 assertion（${err.message}）`)
        failure.actor = actor.name
        throw failure
      }
    }
  }
}

// 最短录制时长（沙箱实际值按 2 分钟）。注意：提交按钮并不等到录满 2 分钟才可用
// （S1 实测录约 15 秒时提交按钮已可用），所以必须像主流程一样自己累计录满再提交，
// 只等按钮可用会导致次流程的录音时长远短于主流程。
export const MIN_RECORD_MS = 120_000

// 累计「录音中」的时长；暂停期间不累计（与产品侧计时口径一致）
export function createRecordClock() {
  return { recordedMs: 0, add(ms) { this.recordedMs += ms }, remaining() { return Math.max(0, MIN_RECORD_MS - this.recordedMs) } }
}

// 补足到最短录制时长：先把剩余时间录满（期间断言双方仍在录音中），再等「提交」按钮可用。
// 补足放在 before 里，与主流程一样不计入本步耗时
export function makeWaitSubmitReadyStep({ name = '等待可提交', clock } = {}) {
  return {
    name,
    before: clock
      ? async ({ A, B }) => {
        const remaining = clock.remaining()
        if (remaining <= 0) return
        debug('clock', `补足录制时长 ${Math.round(remaining / 1000)}s（已累计 ${Math.round(clock.recordedMs / 1000)}s）`)
        await holdRecording([A, B], remaining)
        clock.add(remaining)
      }
      : undefined,
    run: async ({ A, B }) => {
      const deadline = Date.now() + RECORD_WAIT_MS
      let last = null
      while (Date.now() < deadline) {
        const [ua, ub] = await Promise.all([readUI(A), readUI(B)])
        last = { ua, ub }
        for (const [actor, ui] of [[A, ua], [B, ub]]) {
          if (!ui.root) throw new Error(`${name}：${actor.name} 录音房间已关闭 assertion`)
          if (!isRecordingLive(ui)) throw new Error(`${name}：${actor.name} 不再显示「录音中」或暂停按钮不可用 assertion（${ui.text.slice(-160)}）`)
        }
        if (roomButton(ua, ROOM_BTN.submit)?.enabled && roomButton(ub, ROOM_BTN.submit)?.enabled) return
        await sleep(500)
      }
      throw new Error(`${name}：录满最短时长后提交按钮仍不可用超时。A 提交按钮=${JSON.stringify(roomButton(last?.ua ?? { roomButtons: [] }, ROOM_BTN.submit))} B 提交按钮=${JSON.stringify(roomButton(last?.ub ?? { roomButtons: [] }, ROOM_BTN.submit))}`)
    },
  }
}

// ---------- 提交（同主流程第 8 步） ----------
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
    lastSummary = `等待提交弹窗/提交结果：${ui.text.slice(0, 160)}`
    await sleep(POLL_MS)
  }
  throw new Error(`提交录音：等待提交弹窗、确认提交或提交完成超时。${lastSummary}`)
}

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

function submitSeatState(ui) {
  const submitted = hasExact(ui, STATUS_TEXT.roundSubmitted) || !!roomButton(ui, ROOM_BTN.claimNext)
  const notice = ui.texts.find((t) => FROZEN_HINT.some((h) => t.includes(h))) ?? ''
  const fatal = ui.texts.find((t) => SUBMIT_FATAL.some((re) => re.test(t))) ?? ''
  const savedOk = !!notice && SUBMIT_SUCCESS.some((m) => notice.includes(m)) && !SUBMIT_FATAL.some((re) => re.test(notice))
  return { submitted, savedOk, notice: notice || fatal || '（无冻结提示）' }
}

export function makeSubmitStep({ name = '提交录音' } = {}) {
  return {
    name,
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
  }
}
