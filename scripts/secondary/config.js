// 次流程配置常量。次流程独立于 scripts/probe.js（主流程），两边互不 import。
import path from 'node:path'

export const ROOT = path.resolve(import.meta.dirname, '../..')
process.chdir(ROOT) // Midscene 的报告和缓存写在当前目录的 midscene_run/ 下
try {
  process.loadEnvFile(path.join(ROOT, '.env'))
} catch { /* 没有 .env 时依赖外部环境变量 */ }

export const HEADED = process.argv.includes('--headed')
export const DEBUG = process.argv.includes('--debug')
export const TOKEN_KEY = 'molar-tool-gui:auth-token'
export const WAIT_MS = 120_000 // 等待对方操作、等待页面状态的上限
export const POLL_MS = 250
export const RECORD_WAIT_MS = 180_000 // 等「提交」按钮可用（录满最短时长 2 分钟）
export const SUBMIT_WAIT_MS = 240_000 // 等提交弹窗、上传、finalize、molar 投递完成
export const FAILURE_SCREENSHOT_TIMEOUT_MS = 30_000 // 独立失败截图连接的 CDP 超时
export const TEARDOWN_TIMEOUT_MS = 300_000 // 失败或完成后的统一收尾上限
export const RECORDS_FILE = path.join(ROOT, 'midscene_run', 'records', 'secondary_steps.jsonl')
export const ARTIFACT_DIR = path.join(ROOT, 'artifacts')
export const NAVIGATION_ERROR = /detached Frame|frame was detached|Execution context was destroyed|context was destroyed|Target closed/i

export function requireEnv(name) {
  const value = process.env[name]
  if (!value) {
    console.error(`缺少环境变量 ${name}，请检查 .env`)
    process.exit(2)
  }
  return value
}

export const BASE_URL = requireEnv('DACT_BASE_URL')

export function debug(...args) {
  if (DEBUG) console.log(`[debug ${new Date().toISOString().slice(11, 19)}]`, ...args)
}

export function elapsed(t0) {
  return Math.round(performance.now() - t0)
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}
