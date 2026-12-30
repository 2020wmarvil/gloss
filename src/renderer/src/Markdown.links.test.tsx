// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { LocalFileLinks, Markdown, MarkdownImageDirectory } from './Markdown'
import { PRIVATE_NETWORK_IMAGE, WEB_IMAGES_OFF } from '../../shared/imageLink'
import type { GlossEvent } from '../../shared/ipc'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let root: Root | undefined
afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

it('opens local links only on click, prevents navigation, and shows editor failures', async () => {
  const openFileLink = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(window, 'gloss', { configurable: true, value: { openFileLink } })
  const el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
  await act(async () => root!.render(<Markdown text="[plan](/C:/work/MILESTONES.md:146)" />))
  expect(openFileLink).not.toHaveBeenCalled()
  const link = el.querySelector('a')!
  const click = new MouseEvent('click', { bubbles: true, cancelable: true })
  await act(async () => { link.dispatchEvent(click) })
  expect(click.defaultPrevented).toBe(true)
  expect(openFileLink).toHaveBeenCalledExactlyOnceWith('/C:/work/MILESTONES.md:146')

  openFileLink.mockRejectedValueOnce(new Error('File no longer exists'))
  await act(async () => link.click())
  expect(el.querySelector('[role="alert"]')?.textContent).toContain('File no longer exists')
  await act(async () => link.click())
  expect(el.querySelector('[role="alert"]')).toBeNull()
})

it('loads images through the main process, never by URL, and shows failures', async () => {
  const data = 'data:image/png;base64,aGVsbG8='
  const readMarkdownImage = vi.fn((src: string) => src.startsWith('https:') ? Promise.reject(new Error('Network down')) : Promise.resolve(data))
  Object.defineProperty(window, 'gloss', { configurable: true, value: { readMarkdownImage } })
  const el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
  await act(async () => root!.render(
    <MarkdownImageDirectory value="C:/project">
      <Markdown text="![QR](qr.png) ![tracker](https://example.com/pixel.png) ![unsafe](javascript:alert)" />
    </MarkdownImageDirectory>
  ))
  expect(readMarkdownImage.mock.calls).toEqual([['qr.png', 'C:/project'], ['https://example.com/pixel.png', 'C:/project']])
  expect(el.querySelector('img')?.getAttribute('src')).toBe(data)
  expect(el.querySelector('[role="status"]')?.textContent).toContain('Network down')
  expect(el.querySelector('img')?.alt).toBe('QR')
  expect(el.querySelectorAll('img')).toHaveLength(1)
  readMarkdownImage.mockRejectedValueOnce(new Error('File no longer exists'))
  await act(async () => root!.render(<Markdown text="![Missing](C:/missing.png)" />))
  expect(el.querySelector('img')).toBeNull()
  expect(el.querySelector('[role="status"]')?.textContent).toContain('File no longer exists')
})

it('offers to turn web images on where they are off, loads them once it is, and hides local-network ones', async () => {
  const data = 'data:image/png;base64,aGVsbG8='
  let on = false
  let emit: (event: GlossEvent) => void = () => {}
  const readMarkdownImage = vi.fn((src: string) => src.includes('192.168.')
    ? Promise.reject(new Error(`Error invoking remote method 'gloss:readMarkdownImage': Error: ${PRIVATE_NETWORK_IMAGE}`))
    : on ? Promise.resolve(data) : Promise.reject(new Error(WEB_IMAGES_OFF)))
  const update = vi.fn(async () => {
    on = true
    emit({ type: 'settings', state: { global: { remoteImages: true } } } as unknown as GlossEvent)
  })
  const onEvent = vi.fn((listener: (event: GlossEvent) => void) => { emit = listener; return () => {} })
  Object.defineProperty(window, 'gloss', { configurable: true, value: { readMarkdownImage, onEvent, settings: { update } } })
  const el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
  const text = '![Cat](https://example.com/cat.png)\n\n![Router](http://192.168.1.1/logo.png)'
  await act(async () => root!.render(<Markdown text={text} />))
  expect(el.querySelector('.md')?.textContent).not.toContain('Router')
  expect(el.querySelectorAll('p:empty')).toHaveLength(1)
  const button = el.querySelector('button')!
  expect(button.textContent).toBe('Show web images')
  expect(el.textContent).toContain('[image: Cat]')
  await act(async () => button.click())
  expect(update).toHaveBeenCalledExactlyOnceWith({ global: { remoteImages: true } })
  expect(el.querySelector('img')?.getAttribute('src')).toBe(data)
  expect(el.querySelector('button')).toBeNull()

  on = false
  await act(async () => root!.render(<LocalFileLinks.Provider value={false}><Markdown text="![Dog](https://example.com/dog.png)" /></LocalFileLinks.Provider>))
  expect(el.querySelector('button')).toBeNull()
  expect(el.querySelector('[role="status"]')?.textContent).toContain(WEB_IMAGES_OFF)
})
