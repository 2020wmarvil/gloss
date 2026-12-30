import { fileLink } from './fileLink'

/** Why a web image didn't load, as the main process words it; the renderer shows a button to turn the setting on for the first and hides the second. */
export const WEB_IMAGES_OFF = 'Web images are off.'
export const PRIVATE_NETWORK_IMAGE = 'Images on this computer or the local network are not loaded from links.'

/** Images may be local absolute paths or paths relative to the session directory. */
export function imageLink(src: string): string | null {
  const absolute = fileLink(src)
  if (absolute) return absolute.path
  let path: string
  try { path = decodeURIComponent(src) } catch { return null }
  if (!path || /[:?#]/.test(path) || /^[\\/]/.test(path) || Array.from(path).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) return null
  return path
}
