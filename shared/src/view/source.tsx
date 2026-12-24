/** Where this version's source code is. A modified copy must point this at its own source. */
export const SOURCE_URL = 'https://github.com/upmcplanetracker/immich-public-proxy'

/**
 * The offer of the source code to visitors, at the bottom of the public pages.
 * AGPL-3.0 section 13 requires it from modified versions, so it has no off switch.
 */
export function SourceLink () {
  return (
    <footer class="source-link" style="text-align: center; font-size: 12px">
      <a href={SOURCE_URL} target="_blank" rel="noopener noreferrer">Source code (AGPL-3.0)</a>
    </footer>
  )
}
