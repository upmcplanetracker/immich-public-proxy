import { AssetType, jsonForInlineScript, SourceLink, ThemeScript } from '@ipp/core'
import { ArchiveFormat, GalleryItem, LightboxConfig, MetadataConfig, GroupByDateMode } from '../shared/types'
import { ASSET_VERSION } from '../version'

export type { GalleryItem, LightboxConfig, MetadataConfig, GroupByDateMode }

export interface GalleryProps {
  items: GalleryItem[]
  title: string
  description: string
  publicBaseUrl: string
  path: string
  showDownloadZip: boolean
  // What the archive buttons can download as; the first is the default
  downloadFormats?: ArchiveFormat[]
  showTitle: boolean
  // Formatted "available until" date shown in the subtitle, or undefined when
  // ipp.gallery.showExpiryDate is off or the share never expires.
  expiryDate?: string
  openItem?: number
  ogImageItem?: GalleryItem
  lightboxConfig: LightboxConfig
  metadataConfig: MetadataConfig
  groupByDate: GroupByDateMode | false
  metaBase?: string
  pageSize?: number
  passwordProtected?: boolean
  // The upload service's page for this share, when it accepts uploads
  uploadLink?: string
  // Set when the upload service is assumed rather than configured: the button
  // stays hidden until the client finds this URL answering
  uploadHealthcheck?: string
}

export function Gallery (props: GalleryProps) {
  const initJson = jsonForInlineScript({
    items: props.items,
    openItem: props.openItem,
    lightboxConfig: props.lightboxConfig,
    metadataConfig: props.metadataConfig,
    groupByDate: props.groupByDate,
    metaBase: props.metaBase,
    pageSize: props.pageSize,
    passwordProtected: props.passwordProtected
  })
  const firstItem = props.items[0]
  // og:image prefers the album cover (passed via props); for videos, previewUrl
  // points to the .mp4, so use thumbnailUrl to keep og:image a still JPEG.
  const ogItem = props.ogImageItem || firstItem
  const ogImageAsset = ogItem
    ? (ogItem.type === AssetType.video ? ogItem.thumbnailUrl : ogItem.previewUrl)
    : ''
  const ogImageUrl = ogItem ? props.publicBaseUrl + ogImageAsset : ''
  // The title block also carries the subtitle (item count + optional expiry),
  // so it renders when a title is wanted OR there's an expiry date to show.
  const showHeaderText = props.showTitle || !!props.expiryDate
  // With archives off (`IPP_DOWNLOAD_FORMATS=none`) a selection can still be saved as separate files
  const hasArchives = props.downloadFormats?.length !== 0
  const showDownloadAll = props.showDownloadZip && hasArchives

  return (
    <html lang="en">
      <head>
        <ThemeScript src={`/share/static/${ASSET_VERSION}/theme.js`}/>
        <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover"/>
        <title>{props.title}</title>
        <meta property="og:title" content={props.title}/>
        <meta name="twitter:title" content={props.title}/>
        {props.description && <>
          <meta name="description" content={props.description}/>
          <meta property="og:description" content={props.description}/>
          <meta property="twitter:description" content={props.description}/>
        </>}
        {firstItem && <>
          <meta property="og:image" content={ogImageUrl}/>
          <meta name="twitter:image" content={ogImageUrl}/>
          <meta name="twitter:card" content="summary_large_image"/>
        </>}
        <link rel="icon" href="/share/static/favicon.ico" type="image/x-icon"/>
        <link rel="apple-touch-icon" href="/share/static/apple-touch-icon.png"/>
        <link type="text/css" rel="stylesheet" href={`/share/static/${ASSET_VERSION}/theme.css`}/>
        <link type="text/css" rel="stylesheet" href={`/share/static/${ASSET_VERSION}/style.css`}/>
        <link type="text/css" rel="stylesheet" href={`/share/static/${ASSET_VERSION}/photoswipe/photoswipe.css`}/>
        <link type="text/css" rel="stylesheet" href={`/share/static/${ASSET_VERSION}/photoswipe-overrides.css`}/>
      </head>
      <body>
        {(showHeaderText || props.showDownloadZip || props.uploadLink) && (
          <header id="header" hidden={!showHeaderText && !showDownloadAll && (!props.uploadLink || !!props.uploadHealthcheck)}>
            {showHeaderText && (
              <div class="header-text">
                {props.showTitle && <h1>{props.title || 'Gallery'}</h1>}
                <p class="subtitle">
                  {props.items.length}{' '}
                  {props.items.length === 1 ? 'item' : 'items'}
                  {props.expiryDate && (
                    <>{' · available until '}{props.expiryDate}</>
                  )}
                </p>
              </div>
            )}
            <div class="header-actions">
              {/* The client shows this on touch screens */}
              {props.showDownloadZip && <button id="select-start" class="toolbar-btn-text" type="button" hidden>Select</button>}
              {props.uploadLink && (
                <a id="upload-link" class="header-action" href={props.uploadLink} title="Add photos" aria-label="Add photos"
                  hidden={!!props.uploadHealthcheck} data-healthcheck={props.uploadHealthcheck}>
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path fill="currentColor" d="M7 19L12 14L13.88 15.88C13.33 16.79 13 17.86 13 19H7M10 10.5C10 9.67 9.33 9 8.5 9S7 9.67 7 10.5 7.67 12 8.5 12 10 11.33 10 10.5M13.09 20H6V4H13V9H18V13.09C18.33 13.04 18.66 13 19 13C19.34 13 19.67 13.04 20 13.09V8L14 2H6C4.89 2 4 2.9 4 4V20C4 21.11 4.89 22 6 22H13.81C13.46 21.39 13.21 20.72 13.09 20M18 15V18H15V20H18V23H20V20H23V18H20V15H18Z"/>
                  </svg>
                </a>
              )}
              {showDownloadAll && (props.downloadFormats?.length ?? 0) > 1 && (
                <select id="archive-format" title="Download format" aria-label="Download format">
                  {props.downloadFormats?.map(format => <option key={format} value={format}>{'.' + format}</option>)}
                </select>
              )}
              {showDownloadAll && (
                <a id="download-all" class="header-action" href={props.path + '/download'} title="Download all" aria-label="Download all">
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path fill="currentColor" d="M5,20H19V18H5M19,9H15V3H9V9H5L12,16L19,9Z"/>
                  </svg>
                </a>
              )}
            </div>
          </header>
        )}
        {props.description && (
          <p id="album-description">{props.description}</p>
        )}
{/* Container is intentionally empty - web.js's virtualisation manager
            populates it with only the tiles within the viewport buffer. */}
        <div id="gallery"></div>
        {/* Shown by the client when the share has more than one page of the smallest size */}
        <nav id="pager" aria-label="Gallery pages" hidden>
          <div id="pager-nav">
            <button id="pager-first" class="toolbar-btn" type="button" title="First page" aria-label="First page">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M18.41,16.59L13.82,12L18.41,7.41L17,6L11,12L17,18L18.41,16.59M6,6H8V18H6V6Z"/></svg>
            </button>
            <button id="pager-prev" class="toolbar-btn" type="button" title="Previous page" aria-label="Previous page">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M15.41,16.58L10.83,12L15.41,7.41L14,6L8,12L14,18L15.41,16.58Z"/></svg>
            </button>
            <span id="pager-status" role="status"></span>
            <button id="pager-next" class="toolbar-btn" type="button" title="Next page" aria-label="Next page">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M8.59,16.58L13.17,12L8.59,7.41L10,6L16,12L10,18L8.59,16.58Z"/></svg>
            </button>
            <button id="pager-last" class="toolbar-btn" type="button" title="Last page" aria-label="Last page">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M5.59,7.41L10.18,12L5.59,16.59L7,18L13,12L7,6L5.59,7.41M16,6H18V18H16V6Z"/></svg>
            </button>
          </div>
          <label>
            Per page{' '}
            <select id="pager-size">
              <option value="25">25</option>
              <option value="50">50</option>
              <option value="100">100</option>
              <option value="200">200</option>
              <option value="0">All</option>
            </select>
          </label>
        </nav>
        {props.showDownloadZip && (
          <div id="select-toolbar" hidden>
            <div id="select-note" hidden>
              <span id="select-note-text" role="status"></span>
              <button id="select-none" type="button">Deselect all</button>
            </div>
            <button id="select-cancel" class="toolbar-btn" type="button" aria-label="Exit selection mode">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path fill="currentColor" d="M19,6.41L17.59,5L12,10.59L6.41,5L5,6.41L10.59,12L5,17.59L6.41,19L12,13.41L17.59,19L19,17.59L13.41,12L19,6.41Z"/>
              </svg>
            </button>
            <span id="select-count">0 selected</span>
            <button id="select-all" class="toolbar-btn-text" type="button">Select all</button>
            {/* The client shows this where the browser can share files */}
            <button id="select-share" class="toolbar-btn" type="button" title="Share or save to Photos" aria-label="Share selected or save to Photos" hidden>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path fill="currentColor" d="M12,1L8,5H11V14H13V5H16M18,23H6C4.89,23 4,22.1 4,21V9A2,2 0 0,1 6,7H9V9H6V21H18V9H15V7H18A2,2 0 0,1 20,9V21A2,2 0 0,1 18,23Z"/>
              </svg>
            </button>
            <button id="select-download-files" class="toolbar-btn" type="button" title="Download as separate files" aria-label="Download selected as separate files">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path fill="currentColor" d="M9,1V7H5L12,14L19,7H15V1H9M5,16V18H19V16H5M5,20V22H19V20H5Z"/>
              </svg>
            </button>
            {hasArchives && <button id="select-download" class="toolbar-btn" type="button" title="Download as one file" aria-label="Download selected as one file">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path fill="currentColor" d="M20 6H12L10 4H4C2.9 4 2 4.9 2 6V18C2 19.1 2.9 20 4 20H20C21.1 20 22 19.1 22 18V8C22 6.9 21.1 6 20 6M20 18H16V16H14V18H4V8H14V10H16V8H20V18M16 12V10H18V12H16M14 12H16V14H14V12M18 16H16V14H18V16Z"/>
              </svg>
            </button>}
          </div>
        )}
        <SourceLink/>
        {/* Init params for web.js (read at module load). Using a JSON script
            block avoids the cross-script-type coordination problems that come
            with mixing classic and module scripts. */}
        <script
          type="application/json"
          id="ipp-init"
          dangerouslySetInnerHTML={{ __html: initJson }}
        />
        <script type="module" src={`/share/static/${ASSET_VERSION}/js/client/init.js`}></script>
      </body>
    </html>
  )
}
