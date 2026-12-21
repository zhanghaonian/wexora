/**
 * 引导弹框的提示音：用 Web Audio 现场合成，不引入音频资源。
 *
 * 四种音色对应设计稿：
 *   - ethereal 空灵提示：四个上行正弦音，长释放，像氛围铺底；
 *   - soft     轻触提示：两个短音，干净、不打断；
 *   - chord    完成和弦：大三和弦同时响起，收束感；
 *   - mute     静音模式：不发声。
 *
 * 音频上下文懒创建：首次用户手势（点卡片 / 试听）时才 new，避免浏览器
 * 自动播放策略把上下文挂成 suspended。
 */

export type SoundProfile = 'ethereal' | 'soft' | 'chord' | 'mute'

let audio: AudioContext | undefined

function context(): AudioContext | undefined {
  if (typeof window === 'undefined') return undefined
  const Ctor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (Ctor === undefined) return undefined
  if (audio === undefined) audio = new Ctor()
  if (audio.state === 'suspended') void audio.resume()
  return audio
}

interface Note {
  frequency: number
  at: number
  duration: number
  gain: number
  type: OscillatorType
}

const PROFILES: Record<Exclude<SoundProfile, 'mute'>, Note[]> = {
  ethereal: [
    { frequency: 523.25, at: 0, duration: 1.5, gain: 0.16, type: 'sine' },
    { frequency: 659.25, at: 0.1, duration: 1.5, gain: 0.13, type: 'sine' },
    { frequency: 783.99, at: 0.2, duration: 1.5, gain: 0.11, type: 'sine' },
    { frequency: 1046.5, at: 0.3, duration: 1.7, gain: 0.08, type: 'sine' },
  ],
  soft: [
    { frequency: 659.25, at: 0, duration: 0.32, gain: 0.14, type: 'sine' },
    { frequency: 880, at: 0.09, duration: 0.4, gain: 0.1, type: 'sine' },
  ],
  chord: [
    { frequency: 261.63, at: 0, duration: 1.1, gain: 0.1, type: 'triangle' },
    { frequency: 329.63, at: 0, duration: 1.1, gain: 0.09, type: 'triangle' },
    { frequency: 392, at: 0, duration: 1.1, gain: 0.08, type: 'triangle' },
  ],
}

/** 在用户手势里调用一次，提前创建 / 唤醒音频上下文，避免后续自动播放被拦。 */
export function primeAudio(): void {
  context()
}

/** 播放一个音色；mute / 无 AudioContext 时静默。 */
export function playSoundProfile(profile: string): void {
  if (profile === 'mute') return
  const notes = PROFILES[profile as Exclude<SoundProfile, 'mute'>]
  if (notes === undefined) return
  const ctx = context()
  if (ctx === undefined) return
  try {
    const now = ctx.currentTime
    const master = ctx.createGain()
    master.gain.value = 0.9
    const filter = ctx.createBiquadFilter()
    filter.type = 'lowpass'
    filter.frequency.value = 2400
    filter.Q.value = 0.4
    master.connect(filter)
    filter.connect(ctx.destination)

    for (const note of notes) {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = note.type
      osc.frequency.value = note.frequency
      const start = now + note.at
      const end = start + note.duration
      gain.gain.setValueAtTime(0.0001, start)
      gain.gain.exponentialRampToValueAtTime(note.gain, start + 0.02)
      gain.gain.exponentialRampToValueAtTime(0.0001, end)
      osc.connect(gain)
      gain.connect(master)
      osc.start(start)
      osc.stop(end + 0.05)
    }
  } catch {
    /* 音频不可用（权限 / 设备）时静默，不影响引导流程 */
  }
}
