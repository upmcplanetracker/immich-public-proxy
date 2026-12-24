import { describe, expect, it } from 'vitest'
import { openAsBlob, readFileSync } from 'fs'
import { join } from 'path'
import { archiveKind, readArchive } from '../src/client/archive'

/*
  The archive reader of the upload page, on archives written by the tools
  people use: Info-ZIP, GNU tar, gzip and Python. fixtures/ holds the same small
  tree in each format, last modified at 2024-07-04 16:30 UTC.
*/

const fixture = (name: string) => openAsBlob(join(__dirname, 'fixtures', name))
const isMedia = (name: string) => /\.(jpg|png|mov)$/.test(name)
const longName = 'long'.repeat(30) + '.jpg'

async function list (file: Blob, name = 'archive', wants = isMedia, maxSize = 1e9) {
  const found: Record<string, string | undefined> = {}
  const modified: Array<number | undefined> = []
  for await (const entry of readArchive(file, name, { wants, maxSize })) {
    modified.push(entry.modified)
    const blob = await entry.open?.()
    if (blob) expect(blob.size).toBe(entry.size)
    found[entry.name] = await blob?.text()
  }
  return { found, modified }
}

const TREE = {
  'IMG_1.jpg': 'photo one '.repeat(50),
  'clip.mov': 'video '.repeat(100),
  'Ünï.png': 'png'.repeat(30),
  'notes.txt': undefined,
  [longName]: 'long name'
}

describe('readArchive', () => {
  it.each(['infozip.zip', 'prefixed.zip', 'gnu.tar', 'pax.tar.gz'])('reads %s, without folders, links, hidden files and macOS extras', async name => {
    const { found, modified } = await list(await fixture(name), name)
    expect(found).toEqual(TREE)
    for (const time of modified) expect(time).toBe(Date.UTC(2024, 6, 4, 16, 30))
  })

  it('reads a zip written to a pipe, whose sizes come after each file', async () => {
    const { found } = await list(await fixture('streamed.zip'))
    expect(found).toMatchObject(TREE)
  })

  it('reads an old tar with no long names', async () => {
    const { found } = await list(await fixture('ustar.tar'))
    expect(found).toEqual(Object.fromEntries(Object.entries(TREE).filter(([name]) => name !== longName)))
  })

  it('reads the zip64 numbers of a very large zip', async () => {
    expect((await list(await fixture('zip64.zip'))).found).toEqual({ 'a.jpg': 'a.jpg body'.repeat(5), 'b.jpg': 'b.jpg body'.repeat(5) })
  })

  it('names the file in a gz after the gz, and stops at the size limit', async () => {
    const file = await fixture('IMG_1.jpg.gz')
    expect((await list(file, 'IMG_1.jpg.gz')).found).toEqual({ 'IMG_1.jpg': TREE['IMG_1.jpg'] })
    expect((await list(file, 'notes.txt.gz')).found).toEqual({ 'notes.txt': undefined })
    for await (const entry of readArchive(file, 'IMG_1.jpg.gz', { wants: isMedia, maxSize: 100 })) expect(entry.size).toBeGreaterThan(100)
  })

  it('goes by the content, not the name', async () => {
    expect((await list(await fixture('gnu.tar'), 'really-a-tar.zip')).found).toEqual(TREE)
  })

  it('does not unpack what is not wanted', async () => {
    for await (const entry of readArchive(await fixture('pax.tar.gz'), 'a.tgz', { wants: () => false, maxSize: 1 })) expect(entry.open).toBeUndefined()
  })
})

describe('archives that cannot be read', () => {
  const problem = async (file: Blob, name = 'archive') => list(file, name).then(() => 'none', (e: Error) => e.message)

  it('says what is wrong in words for the visitor', async () => {
    expect(await problem(await fixture('password.zip'))).toMatch(/password/)
    expect(await problem(await fixture('bzip2.zip'))).toMatch(/cannot unpack/)
    expect(await problem(new Blob(['just text']))).toMatch(/Not a zip/)
    expect(await problem(new Blob([]))).toMatch(/Not a zip/)
  })

  it('stops a file that unpacks to more than it says', async () => {
    expect(await problem(await fixture('bomb.zip'))).toMatch(/damaged/)
  })

  it.each(['infozip.zip', 'gnu.tar', 'pax.tar.gz', 'zip64.zip', 'IMG_1.jpg.gz'])('reports %s cut off at any point, and never hangs', async name => {
    const whole = readFileSync(join(__dirname, 'fixtures', name))
    for (let length = 1; length < whole.length; length += Math.ceil(whole.length / 40)) {
      const cut = new Blob([whole.subarray(0, length)])
      // Either it says so, or only the padding after the last file is missing
      const result = await list(cut, name).then(({ found }) => found, (e: Error) => e.message)
      if (typeof result === 'string') expect(result).toMatch(/damaged|Not a zip/)
      else expect(result).toEqual(TREE)
    }
  })

  it('survives garbage in place of any part', async () => {
    for (const name of ['infozip.zip', 'gnu.tar', 'pax.tar.gz', 'zip64.zip']) {
      const whole = readFileSync(join(__dirname, 'fixtures', name))
      for (let at = 0; at < whole.length - 8; at += 7) {
        const bad = Buffer.from(whole)
        bad.fill(0xff, at, at + 8)
        await list(new Blob([bad]), name).catch((e: Error) => {
          expect(e.message).toMatch(/damaged|Not a zip|password|cannot unpack|split zip/)
        })
      }
    }
  })
})

describe('archiveKind', () => {
  it('tells archives from photos by name', () => {
    expect(['a.zip', 'a.TAR', 'a.tar.gz', 'a.tgz', 'a.jpg.gz'].map(archiveKind)).toEqual(Array(5).fill('supported'))
    expect(['a.7z', 'a.rar', 'a.tar.bz2', 'a.tar.xz'].map(archiveKind)).toEqual(Array(4).fill('unsupported'))
    expect(archiveKind('zip.jpg')).toBeUndefined()
  })
})
