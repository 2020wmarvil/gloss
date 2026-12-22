// The sound a finished turn makes (SPEC → Notifications): two soft sine notes, synthesized
// so no audio file ships with the app, or a sound the user imported (the Chime sound setting).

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

/**
 * Plays the chime: `sound` (an imported sound's file name) if set and playable, else the built-in one,
 * at `volume` (0 to 100, default 100). Does nothing where Web Audio is missing (tests).
 */
export function playChime(sound?: string, volume = 100): void {
  if (typeof AudioContext === 'undefined' || volume <= 0) return
  context ??= new AudioContext()
  const ctx = context
  void ctx.resume()
  const out = ctx.createGain()
  out.gain.value = Math.min(volume, 100) / 100
  out.connect(ctx.destination)
  if (!sound?.trim()) return playBuiltIn(ctx, out)
  void loadCustom(ctx, sound.trim()).then((buffer) => {
    if (!buffer) return playBuiltIn(ctx, out)
    const source = ctx.createBufferSource()
    source.buffer = buffer
    source.connect(out)
    source.start()
  })
}

/** Drops the decoded sound, so the next chime reads the file again (a new import may reuse a name). */
export function forgetChime(): void {
  custom = null
}

function playBuiltIn(ctx: AudioContext, out: AudioNode): void {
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
    osc.connect(gain).connect(out)
    osc.start(at)
    osc.stop(at + 0.95)
  }
}
