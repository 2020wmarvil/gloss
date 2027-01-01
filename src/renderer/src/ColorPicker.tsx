// A profile's color: presets, a saturation/brightness square with a hue slider for any color, and a
// field that takes a hex or RGB value.
import { useEffect, useRef, useState } from 'react'

export const PRESET_COLORS = ['#4f8ef7', '#2fa36b', '#e0a030', '#e5484d', '#9b6bdf', '#e8508f', '#14a3b8', '#f07a32']

/** `#rgb`, `#rrggbb` (with or without `#`), `rgb(r, g, b)` or `r, g, b` as `#rrggbb`, or null. */
export function parseColor(input: string): string | null {
  const text = input.trim().toLowerCase()
  const hex = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/.exec(text)
  if (hex) return `#${hex[1].length === 3 ? [...hex[1]].map((c) => c + c).join('') : hex[1]}`
  const rgb = /^(?:rgb\()?\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*\)?$/.exec(text)
  if (!rgb) return null
  const parts = rgb.slice(1, 4).map(Number)
  return parts.some((n) => n > 255) ? null : toHex(parts[0], parts[1], parts[2])
}

function toHex(r: number, g: number, b: number): string {
  return `#${[r, g, b].map((n) => Math.round(n).toString(16).padStart(2, '0')).join('')}`
}

/** Hue in degrees, saturation and value from 0 to 1. */
type Hsv = { h: number; s: number; v: number }

export function hexToHsv(hex: string): Hsv {
  const n = parseInt(hex.slice(1), 16)
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((x) => x / 255)
  const max = Math.max(r, g, b)
  const d = max - Math.min(r, g, b)
  const h = d === 0 ? 0 : max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4
  return { h: (h * 60 + 360) % 360, s: max === 0 ? 0 : d / max, v: max }
}

export function hsvToHex({ h, s, v }: Hsv): string {
  const f = (k: number): number => {
    const x = (k + h / 60) % 6
    return (v - v * s * Math.max(0, Math.min(x, 4 - x, 1))) * 255
  }
  return toHex(f(5), f(3), f(1))
}

export function ColorPicker({ value, onChange }: { value: string; onChange(color: string): void }): React.JSX.Element {
  const [hsv, setHsv] = useState(() => hexToHsv(value))
  const [text, setText] = useState(value)
  const area = useRef<HTMLDivElement>(null)
  // A value set from outside (a preset, the field) moves the square; dragging keeps its own hue at grey.
  useEffect(() => {
    setText(value)
    if (hsvToHex(hsv) !== value.toLowerCase()) setHsv(hexToHsv(value))
  }, [value])

  const pick = (next: Hsv): void => {
    setHsv(next)
    onChange(hsvToHex(next))
  }
  const drag = (e: React.PointerEvent<HTMLDivElement>): void => {
    const box = area.current?.getBoundingClientRect()
    if (!box) return
    const clamp = (x: number): number => Math.min(1, Math.max(0, x))
    pick({ h: hsv.h, s: clamp((e.clientX - box.left) / box.width), v: 1 - clamp((e.clientY - box.top) / box.height) })
  }
  const commit = (): void => {
    const parsed = parseColor(text)
    if (parsed) onChange(parsed)
    else setText(value)
  }

  return (
    <div className="color-picker">
      <div className="color-swatches" role="radiogroup" aria-label="Preset colors">
        {PRESET_COLORS.map((c) => (
          <button key={c} type="button" role="radio" aria-checked={c === value.toLowerCase()} aria-label={c}
            className={c === value.toLowerCase() ? 'color-swatch on' : 'color-swatch'} style={{ ['--c' as string]: c }} onClick={() => onChange(c)} />
        ))}
      </div>
      <div ref={area} className="color-area" role="slider" aria-label="Saturation and brightness" aria-valuetext={value}
        style={{ ['--hue' as string]: `hsl(${hsv.h} 100% 50%)` }}
        onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); drag(e) }}
        onPointerMove={(e) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) drag(e) }}>
        <span className="color-area-knob" style={{ left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%`, ['--c' as string]: value }} />
      </div>
      <input type="range" className="color-hue" aria-label="Hue" min={0} max={359} value={Math.round(hsv.h)}
        style={{ ['--c' as string]: `hsl(${hsv.h} 100% 50%)` }} onChange={(e) => pick({ ...hsv, h: Number(e.target.value) })} />
      <div className="color-code">
        <span className="color-chip" style={{ ['--c' as string]: parseColor(text) ?? value }} aria-hidden />
        <input aria-label="Hex or RGB color" spellCheck={false} value={text} onChange={(e) => setText(e.target.value)}
          onBlur={commit} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commit() } }} />
      </div>
    </div>
  )
}
