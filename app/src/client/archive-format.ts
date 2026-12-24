// The archive format choice beside "Download all". It applies to that button
// and to the selection's, and is remembered for the visitor's next share.

const STORAGE_KEY = 'ipp-archive-format'

function choice (): HTMLSelectElement | null {
  return document.getElementById('archive-format') as HTMLSelectElement | null
}

/** The chosen format, or '' for the server's default when there is no choice. */
export function archiveFormat (): string {
  return choice()?.value ?? ''
}

function apply () {
  const format = archiveFormat()
  const all = document.getElementById('download-all') as HTMLAnchorElement | null
  if (all) all.href = all.pathname + '?format=' + encodeURIComponent(format)
}

/** Restore the visitor's last choice, if it is on offer here, and follow changes. */
export function setupArchiveFormat () {
  const select = choice()
  if (!select) return
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    if (stored && Array.from(select.options).some(option => option.value === stored)) select.value = stored
  } catch (e) {
    // Private window: the choice lasts for this visit
  }
  apply()
  select.addEventListener('change', () => {
    apply()
    try {
      localStorage.setItem(STORAGE_KEY, select.value)
    } catch (e) {
      // As above
    }
  })
}
