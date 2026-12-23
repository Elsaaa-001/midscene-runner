#!/usr/bin/env node
/**
 * 次流程（录音中操作剧本）独立入口：不改 scripts/probe.js 主流程。
 * 前缀 1～7 步与主流程一致（单独维护在本目录 prefix.js）；第 7 步后按场景执行暂停/继续/... 并提交。
 *
 * 用法：node scripts/secondary/run.js --scenario=S1 [--headed] [--debug]
 * 记录写入 midscene_run/records/secondary_steps.jsonl，schema 与主流程一致，flow 区分次流程统计。
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import puppeteer from 'puppeteer'
import {
  ROOT, HEADED, RECORDS_FILE, ARTIFACT_DIR, FAILURE_SCREENSHOT_TIMEOUT_MS,
  TEARDOWN_TIMEOUT_MS, elapsed, requireEnv, sleep, debug,
} from './config.js'
import { openActor } from './runtime.js'
import { SCENARIOS } from './scenarios.js'

const args = process.argv.slice(2)
const scenarioArg = args.find((a) => a.startsWith('--scenario='))?.split('=')[1]
const scenarioName = (scenarioArg || 'S1').toUpperCase()
const scenario = SCENARIOS[scenarioName]
if (!scenario) {
  console.error(`未知场景 ${scenarioName}，可选：${Object.keys(SCENARIOS).join(', ')}`)
  process.exit(2)
}

async function main() {
  const runId = randomUUID()
  const steps = scenario.build(scenario.options)
  console.log(`次流程场景 ${scenarioName}：${scenario.description}`)
  console.log(`flow=${scenario.flow} steps=${steps.length}`)

  const browser = await puppeteer.launch({
    headless: !HEADED,
    defaultViewport: { width: 1440, height: 900 },
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  })

  const records = []
  let failed = false
  const actors = {}
  try {
    actors.A = await openActor(browser, runId, 'A', requireEnv('PROBE_TOKEN_A'))
    actors.B = await openActor(browser, runId, 'B', requireEnv('PROBE_TOKEN_B'))

    for (const [i, step] of steps.entries()) {
      if (failed) {
        appendRecord(records, makeRecord(runId, i, step, { status: 'skipped', started_at: new Date().toISOString() }, scenario.flow))
        continue
      }
      let startedAt = new Date().toISOString()
      let t0 = performance.now()
      const warnings = []
      const ctx = { warn: (msg) => { warnings.push(String(msg)); console.warn(`  ! ${String(msg)}`) } }
      try {
        if (step.before) {
          await step.before(actors)
          startedAt = new Date().toISOString()
          t0 = performance.now()
        }
        const status = (await step.run(actors, ctx)) === 'skipped' ? 'skipped' : 'success'
        appendRecord(records, makeRecord(runId, i, step, {
          status, started_at: startedAt, duration_ms: elapsed(t0), warnings,
        }, scenario.flow))
      } catch (err) {
        failed = true
        const duration = elapsed(t0)
        const failureRecord = makeRecord(runId, i, step, {
          status: 'fail',
          started_at: startedAt,
          duration_ms: duration,
          error_type: classify(err),
          error_msg: `[${err.actor ?? '?'}] ${String(err?.message ?? err)}`.slice(0, 500),
          warnings,
        }, scenario.flow)
        appendRecord(records, failureRecord)
        let artifact = null
        try {
          artifact = await withTimeout(
            saveScreenshots(browser, actors, runId, i + 1),
            FAILURE_SCREENSHOT_TIMEOUT_MS * 3,
            '失败截图',
          )
        } catch (screenshotErr) {
          console.warn(`[screenshot] step${i + 1} 整体失败：${screenshotErr.message}`)
        }
        failureRecord.artifact = artifact
        rewriteRecord(failureRecord)
      }
      printProgress(records.at(-1))
    }
  } finally {
    try {
      await withTimeout(teardown(actors, browser), TEARDOWN_TIMEOUT_MS, '浏览器收尾')
    } catch (err) {
      console.warn(`[teardown] ${err.message}`)
      browser.disconnect()
      browser.process()?.kill()
    }
  }

  printSummary(runId, records, scenario)
  process.exitCode = failed ? 1 : 0
}

// ---------- 记录（schema 与主流程一致，flow 区分次流程） ----------
function makeRecord(runId, index, step, fields, flow) {
  return {
    run_id: runId,
    flow,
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
    warnings: fields.warnings?.length ? fields.warnings : null,
  }
}

function classify(err) {
  const msg = String(err?.message ?? err)
  if (/failed to call AI model|model_not_found|AI model request failed|ECONNREFUSED|ENOTFOUND|net::ERR_/i.test(msg)) return 'env'
  if (/assert/i.test(msg)) return 'assertion'
  if (/timeout|timed out|超时/i.test(msg)) return 'timeout'
  return 'script'
}

async function saveScreenshots(browser, actors, runId, stepIndex) {
  fs.mkdirSync(ARTIFACT_DIR, { recursive: true })
  const paths = []
  const screenshotBrowser = await puppeteer.connect({
    browserWSEndpoint: browser.wsEndpoint(),
    protocolTimeout: FAILURE_SCREENSHOT_TIMEOUT_MS,
  })
  try {
    const pages = await screenshotBrowser.pages()
    const pageByTargetId = new Map(pages.map((page) => [page.target()._targetId, page]))
    const actorsList = Object.values(actors)
    const results = await Promise.allSettled(actorsList.map(async (actor) => {
      const file = path.join(ARTIFACT_DIR, `${runId.slice(0, 8)}-sec-step${stepIndex}-${actor.name}.png`)
      const page = pageByTargetId.get(actor.page.target()._targetId)
      if (!page) throw new Error('独立截图连接中找不到对应页面')
      let lastErr = null
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          await page.screenshot({ path: file })
          paths.push(path.relative(ROOT, file))
          lastErr = null
          break
        } catch (err) {
          lastErr = err
          if (attempt === 1) await sleep(500)
        }
      }
      if (lastErr) throw lastErr
    }))
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') {
        console.warn(`[screenshot] step${stepIndex} ${actorsList[index].name} 失败：${result.reason.message}`)
      }
    }
  } finally {
    screenshotBrowser.disconnect()
  }
  return paths.join(',') || null
}

function appendRecord(records, record) {
  records.push(record)
  fs.mkdirSync(path.dirname(RECORDS_FILE), { recursive: true })
  fs.appendFileSync(RECORDS_FILE, JSON.stringify(record) + '\n')
}

function rewriteRecord(record) {
  const lines = fs.readFileSync(RECORDS_FILE, 'utf8').trimEnd().split('\n')
  const index = lines.findIndex((line) => {
    try {
      const current = JSON.parse(line)
      return current.run_id === record.run_id && current.step_index === record.step_index
    } catch {
      return false
    }
  })
  if (index < 0) return
  lines[index] = JSON.stringify(record)
  fs.writeFileSync(RECORDS_FILE, lines.join('\n') + '\n')
}

async function teardown(actors, browser) {
  for (const actor of Object.values(actors)) await actor.agent.destroy().catch(() => {})
  await browser.close().catch(() => {})
}

function withTimeout(promise, timeoutMs, label) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + '超时（' + timeoutMs / 1000 + 's）')), timeoutMs)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function printProgress(r) {
  const mark = { success: '✓', fail: '✘', skipped: '-' }[r.status]
  const detail = r.status === 'fail' ? `  ${r.error_type}: ${r.error_msg}` : ''
  console.log(`${mark} ${r.step_index}. ${r.step}  ${(r.duration_ms / 1000).toFixed(1)}s${detail}`)
  for (const w of r.warnings ?? []) console.log(`  ! 告警: ${w}`)
}

function printSummary(runId, records, flowScenario) {
  const ok = records.every((r) => r.status === 'success' || r.status === 'skipped')
  const warnCount = records.reduce((n, r) => n + (r.warnings?.length ?? 0), 0)
  console.log(`\nrun_id: ${runId}`)
  console.log(`场景: ${scenarioName}  flow: ${flowScenario.flow}`)
  console.log(`结果: ${ok ? '流程成功' : '流程失败'}${warnCount ? `（含 ${warnCount} 条软断言告警，不计入流程结果）` : ''}`)
  console.log(`记录: ${path.relative(ROOT, RECORDS_FILE)}`)
  console.log(`报告: midscene_run/report/${runId.slice(0, 8)}-A.html, ${runId.slice(0, 8)}-B.html`)
}

main().catch((err) => {
  console.error('[secondary] 运行失败', err)
  process.exitCode = 1
})

// 避免 tree-shake 警告：debug 供后续场景扩展使用
void debug
