// The sound a finished turn makes (SPEC → Notifications): two soft sine notes, synthesized
// so no audio file ships with the app, or the user's own sound file (the Chime sound setting).

let context: AudioContext | null = null
/** The decoded custom sound, keyed by its path; null when it can't be read or decoded. */
let custom: { path: string; buffer: Promise<AudioBuffer | null> } | null = null

function loadCustom(ctx: AudioContext, path: string): Promise<AudioBuffer | null> {
  if (custom?.path !== path) {
    const buffer = window.gloss.settings.chimeSound()
      .then((bytes) => (bytes ? ctx.decodeAudioData(bytes.slice().buffer) : null))
      .catch(() => null)
    custom = { path, buffer }
  }
  return custom.buffer
}

/** Plays the chime: `sound` (an audio file's path) if set and playable, else the built-in one. Does nothing where Web Audio is missing (tests). */
export function playChime(sound?: string): void {
  if (typeof AudioContext === 'undefined') return
  context ??= new AudioContext()
  const ctx = context
  void ctx.resume()
  if (!sound?.trim()) return playBuiltIn(ctx)
  void loadCustom(ctx, sound.trim()).then((buffer) => {
    if (!buffer) return playBuiltIn(ctx)
    const source = ctx.createBufferSource()
    source.buffer = buffer
    source.connect(ctx.destination)
    source.start()
  })
}

function playBuiltIn(ctx: AudioContext): void {
  const start = ctx.currentTime + 0.02
  // A rising fifth, E5 then B5, each fading out like a struck bell.
  for (const [i, freq] of [659.25, 987.77].entries()) {
    const at = start + i * 0.12
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.type = 'sine'
    osc.frequency.value = freq
    gain.gain.setValueAtTime(0, at)
    gain.gain.linearRampToValueAtTime(0.18, at + 0.01)
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.9)
    osc.connect(gain).connect(ctx.destination)
    osc.start(at)
    osc.stop(at + 0.95)
  }
}
