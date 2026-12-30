// The context menu for an attached image (in the composer or a sent message): right-click to copy it.
import { useCallback, useState } from 'react'
import { Copy } from 'lucide-react'
import { SelectionContextMenu } from './SelectionMenu'

/** Copies an image (a data URL) to the clipboard as a PNG, the one image type the clipboard takes. */
export async function copyImage(src: string): Promise<void> {
  const img = new Image()
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve()
    img.onerror = () => reject(new Error("Couldn't read the image."))
    img.src = src
  })
  const canvas = document.createElement('canvas')
  canvas.width = img.naturalWidth
  canvas.height = img.naturalHeight
  canvas.getContext('2d')!.drawImage(img, 0, 0)
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Couldn't copy the image."))), 'image/png')
  )
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
}

/** `onContextMenu(src)` for an image's element, and the menu it opens (render it anywhere). */
export function useImageMenu(): { onContextMenu(src: string | null): (e: React.MouseEvent) => void; menu: React.JSX.Element | null } {
  const [at, setAt] = useState<{ x: number; y: number; src: string } | null>(null)
  const close = useCallback(() => setAt(null), [])
  const onContextMenu = (src: string | null) => (e: React.MouseEvent): void => {
    e.preventDefault()
    e.stopPropagation()
    if (src) setAt({ x: e.clientX, y: e.clientY, src })
  }
  const menu = at && (
    <SelectionContextMenu
      x={at.x}
      y={at.y}
      className="image-menu"
      items={[{ label: 'Copy image', icon: Copy, run: () => void copyImage(at.src).catch((err: unknown) => console.error(err)) }]}
      onClose={close}
    />
  )
  return { onContextMenu, menu }
}
