import { describe, it, expect } from 'vitest'
import { renderPage, SOURCE_URL } from '@ipp/core'
import { h } from 'preact'
import { UploadPage, UploadPageProps } from '../src/view/upload'

/* AGPL-3.0 section 13: visitors of a modified version must be offered its source. */

describe('source code link', () => {
  it('is on the upload page', () => {
    const config = { title: 'Test' } as UploadPageProps['config']
    expect(renderPage(h(UploadPage, { config, basePath: '', notice: '' }))).toContain(`<a href="${SOURCE_URL}"`)
  })
})
