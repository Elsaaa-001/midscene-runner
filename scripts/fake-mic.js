/**
 * fake-mic.js：给页面注入一个可控的虚拟麦克风，用来通过前检
 *
 * Chrome 自带的虚拟麦克风只会发出固定的哔声，频宽太窄，过不了前检的 Voice 步骤。
 * 这里在页面加载前替换 navigator.mediaDevices.getUserMedia：音频请求返回一个
 * WebAudio 生成的流，声音由 Node 侧通过 setMicMode() 切换。
 *
 * 前检通过条件（dact-app: plugins/check/src/checks/pre/thresholds.ts）：
 *   - Voice：先静音 10 秒再朗读 10 秒（voice-step.tsx 的 QUIET_PHASE_MS / READ_PHASE_MS）
 *       频宽 bandwidth >= 8000 Hz，朗读峰值 >= -40 dBFS
 *       静音段底噪 noise floor <= -50 dBFS
 *       信噪比 SNR >= 25 dB，且至少 5 秒有效语音
 *   - Leak：播放参考音时麦克风保持安静，泄漏分 < 0.35
 *       （estimateEnergyLeakScore：峰值 < 0.02 且 RMS < 0.01 时为 0）
 *
 * 声音模式：
 *   - quiet   ：约 -76 dBFS 的底噪，用于 Mic、Leak 步骤和其他时间
 *   - speech  ：约 -20 dBFS 的宽带噪声，按每秒约 3.5 个音节的节奏开关，模拟朗读
 *   - guided  ：下一次打开麦克风后，前 10.2 秒为 quiet，之后切到 speech（对应 Voice 步骤）
 */

// 在页面里执行的脚本，必须自包含
function installFakeMic() {
  if (window.__dactFakeMic) return
  const SPEECH_LEVEL = 0.17 // 均匀噪声幅度：RMS 约 -20 dBFS，峰值约 -15 dBFS
  const QUIET_LEVEL = 0.0003 // 均匀噪声幅度：RMS 约 -76 dBFS
  const GUIDED_QUIET_SEC = 10.2 // 比页面的 10 秒静音段略长，避免语音落进静音段
  const SYLLABLE_HZ = 3.5

  let ctx = null
  let speechGain = null
  let mode = 'quiet'
  let guidedPending = false
  const realGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)

  function noiseSource(amplitude) {
    const buffer = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate)
    const data = buffer.getChannelData(0)
    for (let i = 0; i < data.length; i += 1) data[i] = (Math.random() * 2 - 1) * amplitude
    const src = ctx.createBufferSource()
    src.buffer = buffer
    src.loop = true
    src.start()
    return src
  }

  function ensureGraph() {
    if (ctx) return
    ctx = new AudioContext({ sampleRate: 48000 })
    const out = ctx.createGain()
    window.__dactFakeMicOut = out
    // 底噪，一直存在
    noiseSource(QUIET_LEVEL).connect(out)
    // 朗读：宽带噪声 × 音节开关（方波 LFO 0..1）× 模式开关
    const speech = noiseSource(SPEECH_LEVEL)
    const envelope = ctx.createGain()
    envelope.gain.value = 0.5
    const lfo = ctx.createOscillator()
    lfo.type = 'square'
    lfo.frequency.value = SYLLABLE_HZ
    const lfoDepth = ctx.createGain()
    lfoDepth.gain.value = 0.5
    lfo.connect(lfoDepth).connect(envelope.gain)
    lfo.start()
    speechGain = ctx.createGain()
    speechGain.gain.value = 0
    speech.connect(envelope).connect(speechGain).connect(out)
  }

  function apply() {
    if (!ctx) return
    const now = ctx.currentTime
    speechGain.gain.cancelScheduledValues(now)
    speechGain.gain.setValueAtTime(mode === 'speech' ? 1 : 0, now)
  }

  navigator.mediaDevices.getUserMedia = async function (constraints) {
    if (!constraints || !constraints.audio) return realGetUserMedia(constraints)
    ensureGraph()
    if (ctx.state !== 'running') await ctx.resume().catch(() => {})
    const dest = ctx.createMediaStreamDestination()
    window.__dactFakeMicOut.connect(dest)
    if (guidedPending) {
      // Voice 步骤：从这次打开麦克风开始计时，静音段之后切到朗读
      guidedPending = false
      mode = 'speech'
      const now = ctx.currentTime
      speechGain.gain.cancelScheduledValues(now)
      speechGain.gain.setValueAtTime(0, now)
      speechGain.gain.setValueAtTime(1, now + GUIDED_QUIET_SEC)
    }
    if (constraints.video) {
      const video = await realGetUserMedia({ video: constraints.video })
      return new MediaStream([...dest.stream.getAudioTracks(), ...video.getVideoTracks()])
    }
    return dest.stream
  }

  window.__dactFakeMic = {
    setMode(next) {
      if (next === 'guided') {
        guidedPending = true
        mode = 'quiet'
      } else {
        guidedPending = false
        mode = next
      }
      apply()
      return mode
    },
    state: () => ({ mode, guidedPending, context: ctx ? ctx.state : 'none' }),
  }
}

/** 页面加载前注入虚拟麦克风。页面跳转后会自动重新注入 */
export async function attachFakeMic(page) {
  await page.evaluateOnNewDocument(installFakeMic)
}

/** 切换声音模式：quiet / speech / guided */
export async function setMicMode(page, mode) {
  return page.evaluate((m) => window.__dactFakeMic?.setMode(m) ?? 'not-installed', mode)
}
