import { describe, it, expect } from 'vitest'
import { Password, renderPage, SOURCE_URL } from '@ipp/core'
import { h } from 'preact'
import { Gallery, GalleryProps } from '../src/view/gallery'

/* AGPL-3.0 section 13: visitors of a modified version must be offered its source. */

const props: GalleryProps = {
  items: [],
  title: '',
  description: '',
  publicBaseUrl: 'https://example.com',
  path: '/share/k',
  showDownloadZip: false,
  showTitle: false,
  lightboxConfig: { showArrows: true, showDownload: true, mobileArrows: false, autoPlayVideos: false },
  metadataConfig: { descriptionInCaption: false, descriptionInSidebar: false, sidebarHasContent: false, locationWebLink: false },
  groupByDate: false
}

describe('source code link', () => {
  it('is on the gallery page, whatever else the page shows', () => {
    expect(renderPage(h(Gallery, props))).toContain(`<a href="${SOURCE_URL}"`)
  })

  it('is on the password page', () => {
    expect(renderPage(h(Password, { shareKey: 'k', notifyInvalidPassword: false }))).toContain(`<a href="${SOURCE_URL}"`)
  })
})
