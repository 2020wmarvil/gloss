import { describe, expect, it } from 'vitest'
import { hexToHsv, hsvToHex, parseColor, PRESET_COLORS } from './ColorPicker'

describe('parseColor', () => {
  it('takes hex with or without #, short or long, in any case', () => {
    expect(parseColor('#4F8EF7')).toBe('#4f8ef7')
    expect(parseColor('4f8ef7')).toBe('#4f8ef7')
    expect(parseColor(' #abc ')).toBe('#aabbcc')
  })

  it('takes rgb() and bare triples', () => {
    expect(parseColor('rgb(79, 142, 247)')).toBe('#4f8ef7')
    expect(parseColor('79,142,247')).toBe('#4f8ef7')
    expect(parseColor('79 142 247')).toBe('#4f8ef7')
  })

  it('refuses anything else', () => {
    for (const bad of ['', '#12345', 'rgb(256, 0, 0)', 'blue', '#ggg']) expect(parseColor(bad)).toBeNull()
  })
})

describe('hsv', () => {
  it('round-trips every preset', () => {
    for (const c of PRESET_COLORS) expect(hsvToHex(hexToHsv(c))).toBe(c)
  })

  it('offers no grey preset', () => {
    for (const c of PRESET_COLORS) expect(hexToHsv(c).s).toBeGreaterThan(0.3)
  })
})
