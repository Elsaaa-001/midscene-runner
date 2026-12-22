// 次流程场景配置：每次运行选一个场景；场景 = 公共前缀（1～7 步）+ 录音中操作序列 + 提交。
// 新增场景时在这里加一项即可，步骤实现放在 ops.js / 后续的录音中操作模块里。
import { sleep } from './config.js'
import { PREFIX_STEPS } from './prefix.js'
import {
  makePauseStep, makeResumeStep, makeWaitSubmitReadyStep, makeSubmitStep,
  makeReRecordStep, makeOfflineStep, makeResumeIfPausedStep,
  holdRecording, createRecordClock,
} from './ops.js'

const sleepBefore = (ms) => async () => { await sleep(ms) }
const recordBefore = (ms) => async ({ A, B }) => { await holdRecording([A, B], ms) }

export const SCENARIOS = {
  // P0：单次暂停继续
  S1: {
    flow: 'secondary_pause_resume',
    description: 'S1 单次暂停继续：录音 → 暂停 → 等 3s → 继续 → 录满最短时长 → 提交',
    options: { recordMs: 10_000, pauseMs: 3000 },
    build: ({ recordMs = 10_000, pauseMs = 3000 } = {}) => {
      const clock = createRecordClock()
      return [
        ...PREFIX_STEPS,
        makePauseStep({ name: '暂停', before: recordBefore(recordMs), clock, recordedMs: recordMs }),
        makeResumeStep({ name: '继续', before: sleepBefore(pauseMs) }),
        makeWaitSubmitReadyStep({ clock }),
        makeSubmitStep(),
      ]
    },
  },

  // P0：连续暂停继续（默认 3 轮，每轮录制 10s、暂停 3s；可调到 3～5 轮）
  S2: {
    flow: 'secondary_pause_resume',
    description: 'S2 连续暂停继续：暂停/继续 × 3 轮（每轮录 10s、停 3s）→ 录满最短时长 → 提交',
    options: { rounds: 3, recordMs: 10_000, pauseMs: 3000 },
    build: ({ rounds = 3, recordMs = 10_000, pauseMs = 3000 } = {}) => {
      const clock = createRecordClock()
      const steps = [...PREFIX_STEPS]
      for (let i = 1; i <= rounds; i++) {
        steps.push(makePauseStep({ name: `暂停 ${i}/${rounds}`, before: recordBefore(recordMs), clock, recordedMs: recordMs }))
        steps.push(makeResumeStep({ name: `继续 ${i}/${rounds}`, before: sleepBefore(pauseMs) }))
      }
      steps.push(makeWaitSubmitReadyStep({ clock }), makeSubmitStep())
      return steps
    },
  },

  // P1：暂停后重录。无 Host 双采集员房间：B 确认「丢弃本轮」→ A 自动发起新一轮 → B 再确认「确认开始」。
  // 重录后已录时长归零，必须重新录满最短时长（2 分钟）才能提交
  S3: {
    flow: 'secondary_rerecord',
    description: 'S3 暂停后重录：录音 → 暂停 → 继续 → 重录（两次确认）→ 录满最短时长 → 提交',
    options: { recordMs: 10_000, pauseMs: 3000 },
    build: ({ recordMs = 10_000, pauseMs = 3000 } = {}) => {
      const clock = createRecordClock()
      return [
        ...PREFIX_STEPS,
        makePauseStep({ name: '暂停', before: recordBefore(recordMs), clock, recordedMs: recordMs }),
        makeResumeStep({ name: '继续', before: sleepBefore(pauseMs) }),
        // 重录在录音中发起（服务端会先暂停到共同边界）
        makeReRecordStep({ name: '重录', before: recordBefore(recordMs), clock }),
        makeWaitSubmitReadyStep({ clock }),
        makeSubmitStep(),
      ]
    },
  },

  // P1：组合路径——暂停/继续 × 2 → 重录 → 暂停/继续 × 2 → 提交
  S4: {
    flow: 'secondary_rerecord',
    description: 'S4 连续操作 + 重录：暂停/继续 × 2 → 重录 → 暂停/继续 × 2 → 录满最短时长 → 提交',
    options: { rounds: 2, recordMs: 10_000, pauseMs: 3000 },
    build: ({ rounds = 2, recordMs = 10_000, pauseMs = 3000 } = {}) => {
      const clock = createRecordClock()
      const steps = [...PREFIX_STEPS]
      for (let i = 1; i <= rounds; i++) {
        steps.push(makePauseStep({ name: `暂停 ${i}/${rounds}`, before: recordBefore(recordMs), clock, recordedMs: recordMs }))
        steps.push(makeResumeStep({ name: `继续 ${i}/${rounds}`, before: sleepBefore(pauseMs) }))
      }
      steps.push(makeReRecordStep({ name: '重录', before: recordBefore(recordMs), clock }))
      for (let i = 1; i <= rounds; i++) {
        steps.push(makePauseStep({ name: `重录后暂停 ${i}/${rounds}`, before: recordBefore(recordMs), clock, recordedMs: recordMs }))
        steps.push(makeResumeStep({ name: `重录后继续 ${i}/${rounds}`, before: sleepBefore(pauseMs) }))
      }
      steps.push(makeWaitSubmitReadyStep({ clock }), makeSubmitStep())
      return steps
    },
  },

  // P2：录音中 B 断网。心跳 15s，断网 10s 常不足以触发服务端断连检测（此时「自动暂停」记软断言告警）；
  // 断网 25s 更容易触发。重连时长不可控，只控断网时长
  S5: {
    flow: 'secondary_offline',
    description: 'S5 录音中 B 断网：录音 → B 断网 10s → 等重连完成 → （若被暂停则继续）→ 录满最短时长 → 提交',
    options: { target: 'B', offlineMs: 10_000, recordMs: 10_000 },
    build: ({ target = 'B', offlineMs = 10_000, recordMs = 10_000 } = {}) => {
      const clock = createRecordClock()
      return [
        ...PREFIX_STEPS,
        makeOfflineStep({ target, offlineMs, clock, recordedMs: recordMs }),
        makeResumeIfPausedStep({ name: '断网后继续' }),
        makeWaitSubmitReadyStep({ clock }),
        makeSubmitStep(),
      ]
    },
  },

  // P2：录音中 A（发起方）断网 25s——发起方会丢失控制时钟，验证重连后能否恢复控制
  S6: {
    flow: 'secondary_offline',
    description: 'S6 录音中 A 断网 25s：录音 → A 断网 25s → 等重连完成 → （若被暂停则继续）→ 录满最短时长 → 提交',
    options: { target: 'A', offlineMs: 25_000, recordMs: 10_000 },
    build: ({ target = 'A', offlineMs = 25_000, recordMs = 10_000 } = {}) => {
      const clock = createRecordClock()
      return [
        ...PREFIX_STEPS,
        makeOfflineStep({ target, offlineMs, clock, recordedMs: recordMs }),
        makeResumeIfPausedStep({ name: '断网后继续' }),
        makeWaitSubmitReadyStep({ clock }),
        makeSubmitStep(),
      ]
    },
  },

  // P2 变体：B 断网 25s（超过心跳 15s，更稳定触发断连暂停）
  S5B: {
    flow: 'secondary_offline',
    description: 'S5B 录音中 B 断网 25s：录音 → B 断网 25s → 等重连完成 → 继续 → 录满最短时长 → 提交',
    options: { target: 'B', offlineMs: 25_000, recordMs: 10_000 },
    build: ({ target = 'B', offlineMs = 25_000, recordMs = 10_000 } = {}) => {
      const clock = createRecordClock()
      return [
        ...PREFIX_STEPS,
        makeOfflineStep({ target, offlineMs, clock, recordedMs: recordMs }),
        makeResumeIfPausedStep({ name: '断网后继续' }),
        makeWaitSubmitReadyStep({ clock }),
        makeSubmitStep(),
      ]
    },
  },
}
