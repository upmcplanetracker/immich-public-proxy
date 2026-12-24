/*
  Upload rules the page client and the server both apply: the client filters
  with them before anything leaves the browser, the server decides with them.
*/

/** `accept` attribute for the file picker: the camera roll on a phone. */
export const UPLOAD_ACCEPT = 'image/*,video/*'

/**
 * `accept` for the archive picker. A picker of its own, because any other type
 * beside photos and videos makes Android open its file browser, not the camera roll.
 */
export const ARCHIVE_ACCEPT = '.zip,.tar,.tgz,.gz,application/zip,application/x-zip-compressed,application/x-tar,application/gzip,application/x-gzip'

/**
 * Whether a file of this media type may be sent. Any image or video except
 * SVG, the one image type a browser may execute. Immich types an asset by its
 * extension and refuses anything outside its own list, so the finer check is
 * left to Immich.
 */
export function isUploadableType (mimeType: string): boolean {
  const type = (mimeType || '').split(';')[0].trim().toLowerCase()
  if (type === 'image/svg+xml') return false
  return type.startsWith('image/') || type.startsWith('video/')
}

// Extensions Immich stores as SVG, whatever media type the request declares
const REFUSED_EXTENSIONS = new Set(['svg', 'svgz'])

/**
 * Whether a file with this name may be sent. The media type is the sender's
 * claim and Immich types the stored asset by its extension, so the SVG rule
 * has to hold on the name as well or `evil.svg` sent as `image/jpeg` gets in.
 */
export function isUploadableName (filename: string): boolean {
  const extension = filename.split('.').pop()?.toLowerCase() || ''
  return !REFUSED_EXTENSIONS.has(extension)
}

/*
  Types for files a browser reports with an empty or generic `File.type`, as many do
  for HEIC, camera RAW and some video containers: every extension Immich stores. Immich types the asset by its
  extension, so these only need to pass `isUploadableType`.
*/
const TYPE_BY_EXTENSION: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jpe: 'image/jpeg',
  insp: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  jp2: 'image/jp2',
  heic: 'image/heic',
  heif: 'image/heif',
  hif: 'image/heif',
  avif: 'image/avif',
  jxl: 'image/jxl',
  dng: 'image/x-adobe-dng',
  cr2: 'image/x-canon-cr2',
  cr3: 'image/x-canon-cr3',
  nef: 'image/x-nikon-nef',
  nrw: 'image/x-nikon-nrw',
  arw: 'image/x-sony-arw',
  raf: 'image/x-fuji-raf',
  orf: 'image/x-olympus-orf',
  rw2: 'image/x-panasonic-rw2',
  pef: 'image/x-pentax-pef',
  srw: 'image/x-samsung-srw',
  '3fr': 'image/x-hasselblad-3fr',
  ari: 'image/x-arriflex-ari',
  cap: 'image/x-phaseone-cap',
  cin: 'image/x-phantom-cin',
  crw: 'image/x-canon-crw',
  dcr: 'image/x-kodak-dcr',
  erf: 'image/x-epson-erf',
  fff: 'image/x-hasselblad-fff',
  iiq: 'image/x-phaseone-iiq',
  k25: 'image/x-kodak-k25',
  kdc: 'image/x-kodak-kdc',
  mrw: 'image/x-minolta-mrw',
  ori: 'image/x-olympus-ori',
  raw: 'image/x-panasonic-raw',
  rwl: 'image/x-leica-rwl',
  sr2: 'image/x-sony-sr2',
  srf: 'image/x-sony-srf',
  x3f: 'image/x-sigma-x3f',
  psd: 'image/vnd.adobe.photoshop',
  mp4: 'video/mp4',
  m4v: 'video/x-m4v',
  mov: 'video/quicktime',
  webm: 'video/webm',
  avi: 'video/x-msvideo',
  wmv: 'video/x-ms-wmv',
  flv: 'video/x-flv',
  mpg: 'video/mpeg',
  mpeg: 'video/mpeg',
  mpe: 'video/mpeg',
  m2t: 'video/mp2t',
  '3gp': 'video/3gpp',
  '3gpp': 'video/3gpp',
  mxf: 'video/mxf',
  vob: 'video/mpeg',
  mts: 'video/mp2t',
  m2ts: 'video/mp2t',
  mkv: 'video/x-matroska',
  insv: 'video/mp4'
}

/**
 * The browser's type for a file, or one derived from its extension when the
 * browser gives none or a generic one (Chrome reports HEIC from the file
 * picker as `application/octet-stream`).
 */
export function fileType (name: string, browserType: string): string {
  if (isUploadableType(browserType)) return browserType
  const extension = name.split('.').pop()?.toLowerCase() || ''
  return TYPE_BY_EXTENSION[extension] || browserType
}

/** Bytes as a short human-readable string. */
export function formatSize (bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return (bytes / (1024 * 1024 * 1024)).toFixed(1) + ' GB'
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB'
  if (bytes >= 1024) return Math.round(bytes / 1024) + ' KB'
  return bytes + ' bytes'
}

/** Page settings the server renders into the init JSON for the client. */
export interface UploadPageConfig {
  /** Path of this share's upload endpoint, including any mount prefix. */
  uploadUrl: string
  /** Largest single file the server accepts, in bytes. */
  maxFileSize: number
  /** Files larger than this are sent in chunks of this many bytes; 0 sends every file whole. */
  chunkSize: number
  /** Share title, for the drop overlay and the completion message. */
  title: string
  /** Whether the page has a name field, sent with each file as `uploader`. */
  askName: boolean
  /** Whether the page unpacks archives and sends the photos in them. */
  archives: boolean
}

/** Success body of `POST <share>/upload`. */
export interface UploadResponse {
  status: 'created' | 'duplicate'
}

/** Failure body of `POST <share>/upload`. */
export interface UploadErrorResponse {
  error: string
}

/** Success body of `POST <share>/upload/start`: the upload's id and the largest chunk it takes. */
export interface ChunkedStartResponse {
  id: string
  chunkSize: number
}

/** Body of `PUT <share>/upload/<id>` for a chunk that is not the last, and of a 409: the offset to send next. */
export interface ChunkedOffsetResponse {
  offset: number
}
