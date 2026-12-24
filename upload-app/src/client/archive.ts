/*
  Reads zip, tar, tar.gz and gz files in the visitor's browser, so the upload
  page can send what is inside like any other photo. Unpacking here rather than
  on the server keeps every upload rule per photo, and an archive that unpacks
  to far more than it says is only ever the sender's own problem.

  Zip and plain tar are read in place: listing one reads only its headers, and
  an entry's bytes are touched when it is sent. A tar.gz has no index, so its
  entries come out one after another and `inMemory` tells the caller to hold back.
*/

/** One file in an archive. Folders, links and macOS's own extras are left out. */
export interface ArchiveEntry {
  /** The file's own name, without folders */
  name: string
  size: number
  /** Milliseconds since the epoch, or undefined when the archive doesn't say */
  modified?: number
  /** Whether the bytes have already been unpacked and are waiting to be used */
  inMemory: boolean
  /** The file's bytes. Absent when `wants` turned the entry down. */
  open?: () => Promise<Blob>
}

export interface ReadOptions {
  /** Whether the caller will use this file; an unwanted one is skipped without unpacking it */
  wants: (name: string, size: number) => boolean
  /** Largest file to unpack, for a gz, which doesn't say how large its file is */
  maxSize: number
}

/** A problem with the archive, in words for the visitor. */
export class ArchiveError extends Error {}

const DAMAGED = 'The archive is damaged or incomplete'
const CANNOT_UNPACK = 'This browser cannot unpack it. Unpack it first, then send the photos.'
const MAX_ENTRIES = 10_000

const SUPPORTED = /\.(zip|tar|tgz|gz)$/i
const UNSUPPORTED = /\.(7z|rar|bz2|tbz2?|xz|txz|zst|tzst|lz|lz4|lzma)$/i

/** Whether a file is an archive this page unpacks, or one it can only name. */
export function archiveKind (name: string): 'supported' | 'unsupported' | undefined {
  if (SUPPORTED.test(name)) return 'supported'
  return UNSUPPORTED.test(name) ? 'unsupported' : undefined
}

/** List the files in an archive. The kind is told from the content, as a name can be wrong. */
export async function * readArchive (file: Blob, name: string, options: ReadOptions): AsyncGenerator<ArchiveEntry, void, undefined> {
  const start = new Uint8Array(await file.slice(0, BLOCK).arrayBuffer())
  let entries: AsyncGenerator<ArchiveEntry, void, undefined>
  if (start[0] === 0x50 && start[1] === 0x4b) entries = readZip(file, options)
  else if (start[0] === 0x1f && start[1] === 0x8b) entries = readGzip(file, name, options)
  else if (isTarHeader(start)) entries = readTar(new BlobSource(file), options)
  else if (/\.zip$/i.test(name)) entries = readZip(file, options) // one that unpacks itself starts with a program
  else throw new ArchiveError('Not a zip, tar or gz file')
  let count = 0
  for await (const entry of entries) {
    if (++count > MAX_ENTRIES) throw new ArchiveError('More than ' + MAX_ENTRIES + ' files in one archive. The rest was left out.')
    yield entry
  }
}

/** The last part of a path, or undefined for what no visitor means to send: hidden files and macOS resource forks. */
function fileName (path: string): string | undefined {
  if (/(^|\/)__MACOSX\//.test(path)) return undefined
  const name = path.split(/[\\/]/).pop() || ''
  return name && !name.startsWith('.') ? name : undefined
}

// ----- unpacking -----------------------------------------------------------

/** Unpacked bytes are handed to a Blob at this size, which a browser can move out of memory. */
const PART_BYTES = 16 * 1024 * 1024

/** Gathers chunks into one Blob. */
class Collector {
  size = 0
  private parts: Blob[] = []
  private chunks: Uint8Array<ArrayBuffer>[] = []
  private pending = 0

  add (chunk: Uint8Array<ArrayBuffer>) {
    this.size += chunk.length
    this.pending += chunk.length
    this.chunks.push(chunk)
    if (this.pending >= PART_BYTES) this.flush()
  }

  finish (): Blob {
    this.flush()
    return new Blob(this.parts)
  }

  private flush () {
    this.parts.push(new Blob(this.chunks))
    this.chunks = []
    this.pending = 0
  }
}

function decompress (blob: Blob, format: 'gzip' | 'deflate-raw'): ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>> {
  let transform: DecompressionStream
  try {
    transform = new DecompressionStream(format)
  } catch {
    throw new ArchiveError(CANNOT_UNPACK) // Safari before 16.4
  }
  return blob.stream().pipeThrough(transform).getReader() as ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>
}

/** Read one chunk; bytes that don't unpack are the archive's fault. */
async function nextChunk (reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>): Promise<Uint8Array<ArrayBuffer> | undefined> {
  try {
    const { done, value } = await reader.read()
    return done ? undefined : value
  } catch {
    throw new ArchiveError(DAMAGED)
  }
}

/** Unpack to exactly `size` bytes, stopping as soon as there are more. */
async function inflate (packed: Blob, size: number): Promise<Blob> {
  const reader = decompress(packed, 'deflate-raw')
  const collected = new Collector()
  for (let chunk = await nextChunk(reader); chunk; chunk = await nextChunk(reader)) {
    collected.add(chunk)
    if (collected.size > size) break
  }
  if (collected.size !== size) {
    reader.cancel().catch(() => {})
    throw new ArchiveError(DAMAGED)
  }
  return collected.finish()
}

// ----- zip -----------------------------------------------------------------

const ZIP_END = 0x06054b50
const ZIP64_END = 0x06064b50
const ZIP64_LOCATOR = 0x07064b50
const ZIP_ENTRY = 0x02014b50
const ZIP_LOCAL = 0x04034b50
const END_BYTES = 22
const LOCATOR_BYTES = 20
/** The end record can be followed by a comment of up to 64 KB. */
const MAX_COMMENT = 0xffff
const MAX_DIRECTORY_BYTES = 64 * 1024 * 1024

async function viewOf (blob: Blob, start: number, length: number): Promise<DataView> {
  if (start < 0 || start + length > blob.size) throw new ArchiveError(DAMAGED)
  return new DataView(await blob.slice(start, start + length).arrayBuffer())
}

interface ZipDirectory {
  start: number
  bytes: number
  /** Added to every offset, for a zip with something in front of it */
  shift: number
}

/** Find the list of files, which is at the end of a zip. */
async function zipDirectory (file: Blob): Promise<ZipDirectory> {
  const tailStart = Math.max(0, file.size - END_BYTES - MAX_COMMENT - LOCATOR_BYTES)
  const tail = await viewOf(file, tailStart, file.size - tailStart)
  let at = tail.byteLength - END_BYTES
  while (at >= 0 && !(tail.getUint32(at, true) === ZIP_END && at + END_BYTES + tail.getUint16(at + 20, true) <= tail.byteLength)) at--
  if (at < 0) throw new ArchiveError(DAMAGED)

  let end = tailStart + at
  let bytes = tail.getUint32(at + 12, true)
  let offset = tail.getUint32(at + 16, true)
  const disk = tail.getUint16(at + 4, true)
  // Over 4 GB or 65535 files, the real numbers are in a second record
  if (at >= LOCATOR_BYTES && tail.getUint32(at - LOCATOR_BYTES, true) === ZIP64_LOCATOR) {
    end = Number(tail.getBigUint64(at - LOCATOR_BYTES + 8, true))
    const record = await viewOf(file, end, 56)
    if (record.getUint32(0, true) !== ZIP64_END) throw new ArchiveError(DAMAGED)
    bytes = Number(record.getBigUint64(40, true))
    offset = Number(record.getBigUint64(48, true))
  } else if (disk !== 0 && disk !== 0xffff) {
    throw new ArchiveError('One part of a split zip. Send the photos themselves instead.')
  }
  const start = end - bytes
  if (start < offset || bytes > MAX_DIRECTORY_BYTES) throw new ArchiveError(DAMAGED)
  return { start, bytes, shift: start - offset }
}

/** A name marked as UTF-8, or in whatever the packing computer used. */
function zipName (bytes: Uint8Array, utf8: boolean): string {
  try {
    return new TextDecoder('utf-8', { fatal: !utf8 }).decode(bytes)
  } catch {
    return new TextDecoder('windows-1252').decode(bytes)
  }
}

/** A DOS date and time, which is local to the computer that packed the file. */
function dosTime (time: number, date: number): number | undefined {
  if (!date) return undefined
  return new Date(1980 + (date >> 9), ((date >> 5) & 15) - 1, date & 31, time >> 11, (time >> 5) & 63, (time & 31) * 2).getTime()
}

async function * readZip (file: Blob, { wants }: ReadOptions): AsyncGenerator<ArchiveEntry, void, undefined> {
  const directory = await zipDirectory(file)
  const view = await viewOf(file, directory.start, directory.bytes)
  for (let at = 0; at + 46 <= view.byteLength;) {
    if (view.getUint32(at, true) !== ZIP_ENTRY) throw new ArchiveError(DAMAGED)
    const flags = view.getUint16(at + 8, true)
    const method = view.getUint16(at + 10, true)
    let modified = dosTime(view.getUint16(at + 12, true), view.getUint16(at + 14, true))
    let packedSize = view.getUint32(at + 20, true)
    let size = view.getUint32(at + 24, true)
    const nameLength = view.getUint16(at + 28, true)
    const extraLength = view.getUint16(at + 30, true)
    const unixType = view.getUint16(at + 40, true) & 0xf000
    let offset = view.getUint32(at + 42, true)
    const extraStart = at + 46 + nameLength
    const next = extraStart + extraLength + view.getUint16(at + 32, true)
    if (next > view.byteLength) throw new ArchiveError(DAMAGED)

    for (let field = extraStart; field + 4 <= extraStart + extraLength;) {
      const id = view.getUint16(field, true)
      const length = view.getUint16(field + 2, true)
      let data = field + 4
      const fieldEnd = data + length
      if (fieldEnd > extraStart + extraLength) break
      if (id === 0x0001) {
        // Holds only the numbers that did not fit their own field, in this order
        const long = () => {
          if (data + 8 > fieldEnd) throw new ArchiveError(DAMAGED)
          const value = Number(view.getBigUint64(data, true))
          data += 8
          return value
        }
        if (size === 0xffffffff) size = long()
        if (packedSize === 0xffffffff) packedSize = long()
        if (offset === 0xffffffff) offset = long()
      } else if (id === 0x5455 && length >= 5 && view.getUint8(data) & 1) {
        // The same moment without the time zone guess
        modified = view.getInt32(data + 1, true) * 1000
      }
      field = fieldEnd
    }

    const path = zipName(new Uint8Array(view.buffer, at + 46, nameLength), !!(flags & 0x800))
    at = next
    const name = fileName(path)
    // A symbolic link has its target for content
    if (!name || unixType === 0xa000) continue
    if (!wants(name, size)) {
      yield { name, size, modified, inMemory: false }
      continue
    }
    if (flags & 1) throw new ArchiveError('The archive has a password. Unpack it first, then send the photos.')

    const open = async () => {
      const localAt = directory.shift + offset
      const local = await viewOf(file, localAt, 30)
      if (local.getUint32(0, true) !== ZIP_LOCAL) throw new ArchiveError(DAMAGED)
      const dataAt = localAt + 30 + local.getUint16(26, true) + local.getUint16(28, true)
      if (dataAt + packedSize > file.size) throw new ArchiveError(DAMAGED)
      const packed = file.slice(dataAt, dataAt + packedSize)
      if (method === 8) return inflate(packed, size)
      if (method !== 0) throw new ArchiveError(CANNOT_UNPACK) // Deflate64 and the rest
      if (packedSize !== size) throw new ArchiveError(DAMAGED)
      return packed
    }
    yield { name, size, modified, inMemory: false, open }
  }
}

// ----- tar and gzip --------------------------------------------------------

const BLOCK = 512

/** Bytes read from start to end. */
interface Source {
  /** Whether `take` gives bytes that are held in memory */
  readonly inMemory: boolean
  /** The next `length` bytes, or undefined at the very end */
  read: (length: number) => Promise<Uint8Array | undefined>
  skip: (length: number) => Promise<void>
  take: (length: number) => Promise<Blob>
}

class BlobSource implements Source {
  readonly inMemory = false
  private at = 0
  constructor (private readonly blob: Blob) {}

  async read (length: number) {
    return this.at >= this.blob.size ? undefined : new Uint8Array(await (await this.take(length)).arrayBuffer())
  }

  async skip (length: number) {
    await this.take(length)
  }

  async take (length: number) {
    if (this.at + length > this.blob.size) throw new ArchiveError(DAMAGED)
    this.at += length
    return this.blob.slice(this.at - length, this.at)
  }
}

class StreamSource implements Source {
  readonly inMemory = true
  private left: Uint8Array<ArrayBuffer> = new Uint8Array(0)
  constructor (private readonly reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>) {}

  /** The next bytes there are, up to `most`. */
  async some (most: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
    while (!this.left.length) {
      const chunk = await nextChunk(this.reader)
      if (!chunk) return undefined
      this.left = chunk
    }
    const part = this.left.subarray(0, most)
    this.left = this.left.subarray(part.length)
    return part
  }

  /** Put bytes back, to be read again. */
  unread (bytes: Uint8Array) {
    const joined = new Uint8Array(bytes.length + this.left.length)
    joined.set(bytes)
    joined.set(this.left, bytes.length)
    this.left = joined
  }

  async read (length: number) {
    const first = await this.some(length)
    if (!first) return undefined
    const bytes = new Uint8Array(length)
    bytes.set(first)
    for (let at = first.length; at < length;) {
      const part = await this.some(length - at)
      if (!part) throw new ArchiveError(DAMAGED)
      bytes.set(part, at)
      at += part.length
    }
    return bytes
  }

  async skip (length: number) {
    await this.each(length, () => {})
  }

  async take (length: number) {
    const collected = new Collector()
    await this.each(length, part => collected.add(part))
    return collected.finish()
  }

  close () {
    this.reader.cancel().catch(() => {})
  }

  private async each (length: number, use: (part: Uint8Array<ArrayBuffer>) => void) {
    for (let left = length; left > 0;) {
      const part = await this.some(left)
      if (!part) throw new ArchiveError(DAMAGED)
      use(part)
      left -= part.length
    }
  }
}

async function * readGzip (file: Blob, name: string, options: ReadOptions): AsyncGenerator<ArchiveEntry, void, undefined> {
  const source = new StreamSource(decompress(file, 'gzip'))
  try {
    // A gz holds one file, which is often a tar
    const start = new Collector()
    while (start.size < BLOCK) {
      const part = await source.some(BLOCK - start.size)
      if (!part) break
      start.add(part.slice())
    }
    const bytes = new Uint8Array(await start.finish().arrayBuffer())
    source.unread(bytes)
    if (isTarHeader(bytes)) {
      yield * readTar(source, options)
      return
    }
    const inner = fileName(name.replace(/\.gz$/i, ''))
    if (!inner || !options.wants(inner, 0)) {
      if (inner) yield { name: inner, size: 0, inMemory: false }
      return
    }
    const collected = new Collector()
    for (let part = await source.some(PART_BYTES); part; part = await source.some(PART_BYTES)) {
      collected.add(part)
      if (collected.size > options.maxSize) break
    }
    const blob = collected.finish()
    yield { name: inner, size: blob.size, inMemory: true, open: async () => blob }
  } finally {
    source.close()
  }
}

const latin1 = new TextDecoder('latin1')
const utf8 = new TextDecoder()

/** Text in a fixed-width field, up to its first NUL. */
function field (header: Uint8Array, start: number, length: number, decoder = latin1): string {
  const bytes = header.subarray(start, start + length)
  const end = bytes.indexOf(0)
  return decoder.decode(end < 0 ? bytes : bytes.subarray(0, end))
}

/** A number in octal digits or, for one too large for them, in binary. */
function tarNumber (header: Uint8Array, start: number, length: number): number {
  if (header[start] & 0x80) {
    let value = header[start] & 0x7f
    for (let i = start + 1; i < start + length; i++) value = value * 256 + header[i]
    return value
  }
  return parseInt(field(header, start, length).trim() || '0', 8)
}

/** Whether a block is a tar header, going by the checksum every one carries. */
function isTarHeader (block: Uint8Array): boolean {
  if (block.length < BLOCK) return false
  let sum = 0
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : block[i]
  return sum > 256 && sum === tarNumber(block, 148, 8)
}

/** The `key=value` records of a pax header. */
function paxRecords (bytes: Uint8Array): Map<string, string> {
  const records = new Map<string, string>()
  for (let at = 0; at < bytes.length;) {
    const space = bytes.indexOf(32, at)
    const length = space < 0 ? NaN : Number(latin1.decode(bytes.subarray(at, space)))
    if (!(length > space - at)) break
    const record = utf8.decode(bytes.subarray(space + 1, at + length - 1))
    const equals = record.indexOf('=')
    records.set(record.slice(0, equals), record.slice(equals + 1))
    at += length
  }
  return records
}

/** Headers that hold a long name are a few hundred bytes; one that claims more is not worth reading. */
const MAX_META_BYTES = 1024 * 1024

async function * readTar (source: Source, { wants }: ReadOptions): AsyncGenerator<ArchiveEntry, void, undefined> {
  let pax = new Map<string, string>()
  let longName: string | undefined
  for (let header = await source.read(BLOCK); header; header = await source.read(BLOCK)) {
    if (header.every(byte => byte === 0)) return
    if (!isTarHeader(header)) throw new ArchiveError(DAMAGED)
    const type = String.fromCharCode(header[156])
    const size = Number(pax.get('size') ?? tarNumber(header, 124, 12))
    if (!Number.isSafeInteger(size) || size < 0) throw new ArchiveError(DAMAGED)
    const padding = (BLOCK - size % BLOCK) % BLOCK

    // Headers about the entry after them
    if (type === 'x' || type === 'L') {
      if (size > MAX_META_BYTES) throw new ArchiveError(DAMAGED)
      const bytes = await source.read(size) ?? new Uint8Array(0)
      await source.skip(padding)
      if (type === 'x') pax = paxRecords(bytes)
      else longName = field(bytes, 0, bytes.length, utf8)
      continue
    }

    const folder = field(header, 257, 6) === 'ustar' && header[262] === 0 ? field(header, 345, 155, utf8) : ''
    const path = pax.get('path') ?? longName ?? (folder ? folder + '/' : '') + field(header, 0, 100, utf8)
    const modified = Number(pax.get('mtime') ?? tarNumber(header, 136, 12)) * 1000 || undefined
    pax = new Map()
    longName = undefined

    // '0', the older NUL and '7' are files; the rest are folders, links and devices
    const name = ['0', '\0', '7'].includes(type) && !path.endsWith('/') ? fileName(path) : undefined
    if (name && wants(name, size)) {
      const blob = await source.take(size)
      yield { name, size, modified, inMemory: source.inMemory, open: async () => blob }
    } else {
      await source.skip(size)
      if (name) yield { name, size, modified, inMemory: false }
    }
    await source.skip(padding)
  }
  // Every tar ends in an empty block, so without one files may be missing
  throw new ArchiveError(DAMAGED)
}
