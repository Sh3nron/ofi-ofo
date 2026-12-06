/**
 * Copy helper for the one-time key panel. Mirrors the shared CopyField's
 * behaviour (navigator.clipboard, then a hidden textarea) but lets the caller
 * use a primary button. Requested a shared CopyField variant instead.
 */
export async function copyText(value: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value)
      return true
    }
  } catch {
    /* fall through to the legacy path */
  }
  try {
    const area = document.createElement("textarea")
    area.value = value
    area.setAttribute("readonly", "")
    area.className = "fixed top-0 left-0 opacity-0"
    document.body.append(area)
    area.select()
    const copied = document.execCommand("copy")
    area.remove()
    return copied
  } catch {
    return false
  }
}
