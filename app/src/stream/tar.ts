/*
  Just enough of the tar format (POSIX ustar, with pax records) to stream files
  of known length. Written by hand because archiver's own tar support holds a
  stream in memory unless told its size, and throws when a download is aborted.
*/

const BLOCK = 512

export interface TarEntry {
  name: string
  /** Bytes that will follow the header */
  size: number
  mtime?: Date
}

/** The two empty blocks that end an archive. */
export const TAR_END = Buffer.alloc(2 * BLOCK)

/** Zeros that fill a file's last block. */
export function tarPadding (size: number): Buffer {
  return Buffer.alloc((BLOCK - size % BLOCK) % BLOCK)
}

/** A number as octal digits with a closing NUL, filling a field of `width`. */
function octal (value: number, width: number): string {
  return Math.floor(value).toString(8).padStart(width - 1, '0') + '\0'
}

function headerBlock (name: Buffer, size: number, mtime: number, type: '0' | 'x'): Buffer {
  const block = Buffer.alloc(BLOCK)
  name.copy(block, 0, 0, 100)
  block.write(octal(0o644, 8), 100, 'latin1')
  block.write(octal(0, 8), 108, 'latin1') // owner
  block.write(octal(0, 8), 116, 'latin1') // group
  block.write(octal(size, 12), 124, 'latin1')
  block.write(octal(mtime, 12), 136, 'latin1')
  block.write('        ', 148, 'latin1') // the checksum counts its own field as spaces
  block.write(type, 156, 'latin1')
  block.write('ustar\x0000', 257, 'latin1')
  const checksum = block.reduce((sum, byte) => sum + byte, 0)
  block.write(octal(checksum, 7) + ' ', 148, 'latin1')
  return block
}

/** One pax record, `<length> <key>=<value>\n`, where the length counts its own digits. */
function paxRecord (key: string, value: string): Buffer {
  const rest = Buffer.from(' ' + key + '=' + value + '\n')
  let length = rest.length
  while (String(length).length + rest.length !== length) length = String(length).length + rest.length
  return Buffer.concat([Buffer.from(String(length)), rest])
}

/** Largest size the header's 11 octal digits hold: just under 8 GiB. */
const MAX_USTAR_SIZE = 0o77777777777

/** Everything that goes before a file's bytes. A name or size the plain header can't hold gets a pax record. */
export function tarHeader ({ name, size, mtime }: TarEntry): Buffer {
  const bytes = Buffer.from(name)
  const time = Math.max(0, (mtime?.getTime() ?? Date.now()) / 1000)
  const records: Buffer[] = []
  if (bytes.length > 100 || bytes.length !== name.length) records.push(paxRecord('path', name))
  if (size > MAX_USTAR_SIZE) records.push(paxRecord('size', String(size)))
  const header = headerBlock(bytes, size > MAX_USTAR_SIZE ? 0 : size, time, '0')
  if (!records.length) return header
  const pax = Buffer.concat(records)
  return Buffer.concat([headerBlock(Buffer.from('PaxHeader'), pax.length, time, 'x'), pax, tarPadding(pax.length), header])
}
