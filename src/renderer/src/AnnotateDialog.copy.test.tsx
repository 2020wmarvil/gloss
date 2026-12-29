// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const copyToClipboard = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('./capture/annotate', async (original) => ({
  ...(await original<typeof import('./capture/annotate')>()),
  loadImage: async () => ({}) as HTMLImageElement,
  copyToClipboard
}))

const { AnnotateDialog } = await import('./AnnotateDialog')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
beforeEach(async () => {
  copyToClipboard.mockClear()
  vi.stubGlobal('ResizeObserver', class { observe(): void {} disconnect(): void {} })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  const el = document.createElement('div')
  document.body.replaceChildren(el)
  root = createRoot(el)
  await act(async () => root.render(<AnnotateDialog
    initial={{ capture: { data: '', width: 100, height: 100, source: 'Test' }, shapes: [], pins: [{ x: 5, y: 5, note: 'hi' }] }}
    onAdd={() => {}} onCancel={() => {}}
  />))
})
afterEach(() => {
  act(() => root.unmount())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function copyKey(target: Element): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true })
  act(() => target.dispatchEvent(event))
  return event
}

it('copies the capture with its marks and pins on Ctrl+C', async () => {
  const event = copyKey(document.querySelector('.annotate')!)
  expect(event.defaultPrevented).toBe(true)
  expect(copyToClipboard).toHaveBeenCalledWith(expect.objectContaining({ pins: [{ x: 5, y: 5, note: 'hi' }], shapes: [] }))
  await act(async () => {})
  expect(document.querySelector('[role="status"]')?.textContent).toBe('Copied to clipboard')
})

it('leaves Ctrl+C to a note being typed in', () => {
  act(() => document.querySelector<HTMLButtonElement>('button[title="Show pins"]')!.click())
  const event = copyKey(document.querySelector('textarea')!)
  expect(event.defaultPrevented).toBe(false)
  expect(copyToClipboard).not.toHaveBeenCalled()
})
