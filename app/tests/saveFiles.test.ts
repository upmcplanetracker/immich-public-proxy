import { describe, expect, it, vi } from 'vitest'
import { h } from 'preact'
import { renderPage } from '@ipp/core'
import { saveFiles } from '../src/client/save-files'
import { Gallery, GalleryItem, GalleryProps } from '../src/view/gallery'

/*
  Multi-select "download as separate files": the client starts one download
  per selected item, in order, with a pause between them, until cancelled.
*/

const item = (id: string): GalleryItem => ({ id, type: 'IMAGE', previewUrl: '/p', thumbnailUrl: '/t', downloadUrl: '/d/' + id, downloadFilename: id + '.jpg' })
const items = ['a', 'b', 'c'].map(item)

describe('saveFiles', () => {
  it('starts every item in order, waiting only between them', async () => {
    const events: string[] = []
    await saveFiles(items, {
      save: it => events.push(it.id),
      onProgress: started => events.push(String(started)),
      wait: async () => { events.push('wait') },
      cancelled: () => false
    })
    expect(events).toEqual(['a', '1', 'wait', 'b', '2', 'wait', 'c', '3'])
  })

  it('starts nothing more once cancelled during a pause', async () => {
    let cancelled = false
    const save = vi.fn()
    await saveFiles(items, {
      save,
      onProgress: () => {},
      wait: async () => { cancelled = true },
      cancelled: () => cancelled
    })
    expect(save).toHaveBeenCalledTimes(1)
  })
})

describe('selection toolbar', () => {
  const page = (showDownloadZip: boolean, downloadFormats?: GalleryProps['downloadFormats']) => renderPage(h(Gallery, {
    items,
    title: 'Test gallery',
    description: '',
    publicBaseUrl: 'https://example.com',
    path: '/share/k',
    showDownloadZip,
    downloadFormats,
    showTitle: false,
    lightboxConfig: { showArrows: true, showDownload: true, mobileArrows: false, autoPlayVideos: false },
    metadataConfig: { descriptionInCaption: false, descriptionInSidebar: false, sidebarHasContent: false, locationWebLink: false },
    groupByDate: false
  } satisfies GalleryProps))

  it('offers separate files and a zip when downloads are on', () => {
    expect(page(true)).toContain('id="select-download-files"')
    expect(page(true)).toContain('id="select-download"')
  })

  it('offers only separate files when archives are off', () => {
    const html = page(true, [])
    expect(html).toContain('id="select-download-files"')
    for (const id of ['select-download', 'download-all', 'archive-format']) expect(html).not.toContain(`id="${id}"`)
    // There for the Select button, which the client shows on touch screens
    expect(html).toMatch(/<header id="header" hidden/)
  })

  it('offers neither when downloads are off', () => {
    expect(page(false)).not.toContain('select-download')
    expect(page(false)).not.toContain('select-start')
  })
})
