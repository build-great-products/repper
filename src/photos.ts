import { plainProfile } from './profiles.ts'

// Takes what a photo says about where, when and with what it was made out of
// JPEG, PNG and WebP files. The picture itself isn't touched, nor decoded: these
// formats are lists of parts, of which only those that a picture needs are kept.
// What isn't known is left out, and so is all that comes after the end, where
// phones put a second picture or a video with a place of its own.
//
// Which way up it goes is in the same part as the place (EXIF), so a new one is
// written that says that and nothing else. For colour profiles see
// src/profiles.ts.
//
// A photo may be large, and made to be costly. So nothing is copied on the way:
// `Pieces` only notes where what is kept is, and neighbours are one piece. In the
// end the small pieces are moved to the largest, in the memory that the photo is
// in already. There are at most MAX_PARTS parts.

type Bytes = Uint8Array<ArrayBuffer>

export type Photo = {
  type: string
  /** In the same memory as what was given, which is no good any more. */
  bytes: Bytes
  width: number
  height: number
  /** It has more than one picture. */
  moves: boolean
  /** All that it says of its size is the same. */
  agrees: boolean
  /** It has a colour profile that is none of the standard ones. */
  profile: boolean
}

/** One that begins as a photo, and can't be read to its end. */
export class BadPhoto extends Error {}

/**
 * Parts of one file, all told. A progressive JPEG has some 30, and up to a few
 * hundred with a second picture's in it. PNG is often written 8 KB at a time,
 * which makes 2,500 of 20 MB.
 */
export const MAX_PARTS = 20_000

type Slice = { from: number; to: number }

class Pieces {
  private readonly b: Bytes
  private readonly list: (Slice | Bytes)[] = []

  constructor(b: Bytes) {
    this.b = b
  }

  keep(from: number, to: number) {
    const last = this.list.at(-1)
    if (
      last &&
      'from' in last &&
      !(last instanceof Uint8Array) &&
      last.to === from
    ) {
      last.to = to
    } else {
      this.list.push({ from, to })
    }
  }

  add(...pieces: (Slice | Bytes | null)[]) {
    this.list.push(...pieces.filter((p) => p !== null))
  }

  addAll(others: Pieces) {
    for (const piece of others.list) {
      this.list.push(piece)
    }
  }

  get size() {
    return this.list.reduce(
      (n, p) => n + (p instanceof Uint8Array ? p.length : p.to - p.from),
      0,
    )
  }

  /** All of them in a row, where the largest is if they fit around it. */
  joined(): Bytes {
    const { b, list } = this
    const at = (p: Slice | Bytes) =>
      p instanceof Uint8Array ? p : b.subarray(p.from, p.to)
    const copied = (pieces: (Slice | Bytes)[], into: Bytes, start: number) => {
      let next = start
      for (const piece of pieces) {
        const bytes = at(piece)
        into.set(bytes, next)
        next += bytes.length
      }
      return into
    }
    const sizeOf = (pieces: (Slice | Bytes)[]) =>
      pieces.reduce((n, p) => n + at(p).length, 0)
    let most = 0
    let which = -1
    list.forEach((p, i) => {
      if (!(p instanceof Uint8Array) && p.to - p.from > most) {
        most = p.to - p.from
        which = i
      }
    })
    const main = list[which]
    const before = list.slice(0, Math.max(which, 0))
    const after = list.slice(which + 1)
    const [head, tail] = [sizeOf(before), sizeOf(after)]
    if (
      !main ||
      main instanceof Uint8Array ||
      head > main.from ||
      main.to + tail > b.length
    ) {
      return copied(list, new Uint8Array(this.size), 0)
    }
    // Aside first, since they come from the places that they are written over.
    const first = copied(before, new Uint8Array(head), 0)
    const last = copied(after, new Uint8Array(tail), 0)
    b.set(first, main.from - head)
    b.set(last, main.to)
    return b.subarray(main.from - head, main.to + tail)
  }
}

/** Counts the parts of a file, and refuses it once there are too many. */
const counter = () => {
  let n = 0
  return () => {
    n += 1
    if (n > MAX_PARTS) {
      throw new BadPhoto()
    }
  }
}

const ascii = (text: string): Bytes =>
  Uint8Array.from(text, (c) => c.charCodeAt(0))
const textAt = (b: Bytes, at: number, length: number) =>
  String.fromCharCode(...b.subarray(at, at + length))
const starts = (b: Bytes, with_: ArrayLike<number>) =>
  Array.from(with_).every((v, i) => b[i] === v)
const viewOf = (b: Bytes) => new DataView(b.buffer, b.byteOffset, b.byteLength)
const join = (...parts: ArrayLike<number>[]): Bytes => {
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const part of parts) {
    all.set(part, at)
    at += part.length
  }
  return all
}

/** Which way up, from 2 to 8, as EXIF data says. Null if as it is. */
const orientationIn = (tiff: Bytes) => {
  const view = viewOf(tiff)
  try {
    const little = view.getUint16(0) === 0x4949
    const directory = view.getUint32(4, little)
    const count = view.getUint16(directory, little)
    for (let i = 0; i < count; i++) {
      const entry = directory + 2 + i * 12
      if (view.getUint16(entry, little) === 0x0112) {
        const value = view.getUint16(entry + 8, little)
        return value >= 2 && value <= 8 ? value : null
      }
    }
  } catch {
    // It ends too soon, or points beyond its end: then it says nothing.
  }
  return null
}

/** EXIF data that says only which way up. */
const upright = (orientation: number) =>
  // biome-ignore format: as TIFF has it: header, one entry, no more after it
  Uint8Array.from([
    0x4d, 0x4d, 0, 42, 0, 0, 0, 8,
    0, 1,
    0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0,
    0, 0, 0, 0,
  ])

const EXIF = ascii('Exif\0\0')
const ICC = ascii('ICC_PROFILE\0')

const segment = (marker: number, ...data: ArrayLike<number>[]) => {
  const length = data.reduce((n, d) => n + d.length, 2)
  return join([0xff, marker, length >> 8, length & 255], ...data)
}

/** Bytes looked at one by one after an FF, before a search for the next. */
const NEARBY = 32

/**
 * Where the picture data that begins at `start` ends: at the next marker that
 * isn't part of it (FF followed by neither 00 nor a restart), or with the file.
 * Most of a photo is this, with an FF in every few hundred bytes, which the
 * engine's own search finds fastest. Where they are close to each other, as in a
 * file made to be costly, that would be slow, so the next few bytes come first.
 */
const endOfScan = (b: Bytes, start: number) => {
  let at = b.indexOf(0xff, start)
  while (at >= 0) {
    const next = b[at + 1]
    if (next !== 0 && !(next !== undefined && next >= 0xd0 && next <= 0xd7)) {
      return at
    }
    let i = at + 2
    const stop = Math.min(i + NEARBY, b.length)
    while (i < stop && b[i] !== 0xff) {
      i += 1
    }
    at = i < stop ? i : b.indexOf(0xff, i)
  }
  return b.length
}

/** Frames that a picture can have: its size, and how it is stored. */
const isFrame = (marker: number) =>
  marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)
/** Tables, scans, restarts and the number of lines. */
const NEEDED = [0xc4, 0xcc, 0xda, 0xdb, 0xdc, 0xdd]

const jpeg = (b: Bytes, anyProfile: boolean): Photo => {
  const count = counter()
  const body = new Pieces(b)
  const profiles: Slice[] = []
  let jfif: Bytes | null = null
  let orientation: number | null = null
  let size: { width: number; height: number } | null = null
  let scanned = false
  let at = 2
  while (at < b.length) {
    if (b[at] !== 0xff) {
      throw new BadPhoto()
    }
    // Any number of these may stand before a marker.
    while (b[at + 1] === 0xff) {
      at += 1
    }
    const marker = b[at + 1]
    // Cut off right after a scan: programs show those too.
    if (marker === undefined || marker === 0xd9) {
      break
    }
    count()
    const length = ((b[at + 2] ?? 0) << 8) | (b[at + 3] ?? 0)
    const end = at + 2 + length
    // Only what has a length: tables, frames, scans and makers' parts.
    if (
      marker < 0xc0 ||
      (marker >= 0xd0 && marker <= 0xd8) ||
      length < 2 ||
      end > b.length
    ) {
      throw new BadPhoto()
    }
    const data = b.subarray(at + 4, end)
    if (marker === 0xe0) {
      // Without the small picture that may be in it.
      if (textAt(data, 0, 5) === 'JFIF\0' && data.length >= 14) {
        jfif ??= segment(0xe0, data.subarray(0, 12), [0, 0])
      }
    } else if (marker === 0xe1) {
      if (starts(data, EXIF)) {
        orientation ??= orientationIn(data.subarray(EXIF.length))
      }
    } else if (marker === 0xe2) {
      if (starts(data, ICC)) {
        profiles.push({ from: at, to: end })
      }
    } else if (marker === 0xee) {
      // How its colours are stored.
      if (textAt(data, 0, 5) === 'Adobe' && data.length >= 12) {
        body.add(segment(0xee, data.subarray(0, 12)))
      }
    } else if (isFrame(marker)) {
      const [, y1 = 0, y0 = 0, x1 = 0, x0 = 0, colours = 0] = data
      const width = (x1 << 8) | x0
      if (!width || colours < 1 || data.length !== 6 + colours * 3 || size) {
        throw new BadPhoto()
      }
      size = { width, height: (y1 << 8) | y0 }
      body.keep(at, end)
    } else if (NEEDED.includes(marker)) {
      if (marker === 0xda) {
        if (!size) {
          throw new BadPhoto()
        }
        scanned = true
      }
      body.keep(at, end)
    }
    at = end
    if (marker === 0xda) {
      const until = endOfScan(b, at)
      body.keep(at, until)
      at = until
    }
  }
  if (!scanned || !size) {
    throw new BadPhoto()
  }
  const all = new Pieces(b)
  all.add(
    Uint8Array.from([0xff, 0xd8]),
    jfif,
    orientation === null ? null : segment(0xe1, EXIF, upright(orientation)),
  )
  // Those in several segments are large, and so never a standard one.
  const [only] = profiles
  const plain =
    only && profiles.length === 1
      ? plainProfile(b.subarray(only.from + 4 + ICC.length + 2, only.to))
      : undefined
  const other = profiles.length > 0 && plain === undefined
  if (plain) {
    all.add(segment(0xe2, ICC, [1, 1], plain))
  } else if (other && anyProfile) {
    all.add(...profiles)
  }
  all.addAll(body)
  all.add(Uint8Array.from([0xff, 0xd9]))
  return {
    type: 'image/jpeg',
    bytes: all.joined(),
    ...size,
    moves: false,
    agrees: true,
    profile: other && anyProfile,
  }
}

const crc32 = (b: Bytes) => {
  let crc = -1
  for (const byte of b) {
    crc ^= byte
    for (let i = 0; i < 8; i++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return ~crc >>> 0
}

const four = (n: number) => [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255]
const pngPart = (name: string, data: Bytes) => {
  const named = join(ascii(name), data)
  return join(four(data.length), named, four(crc32(named)))
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const ANY = Number.POSITIVE_INFINITY
/** The picture, its colours and size, and how it moves: each with the most bytes
 * that it can have. */
const PNG_PARTS: Record<string, number> = {
  IHDR: 13,
  PLTE: 768,
  IDAT: ANY,
  tRNS: 256,
  cHRM: 32,
  gAMA: 4,
  iCCP: ANY,
  sBIT: 4,
  sRGB: 1,
  cICP: 4,
  mDCV: 24,
  cLLI: 8,
  bKGD: 6,
  pHYs: 9,
  acTL: 8,
  fcTL: 26,
  fdAT: ANY,
}
/** Bits for each sample, by the kind of colours. */
const DEPTHS: Record<number, number[]> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
}

const png = (b: Bytes, anyProfile: boolean): Photo => {
  const count = counter()
  const view = viewOf(b)
  const pieces = new Pieces(b)
  pieces.keep(0, 8)
  let orientation: number | null = null
  let moves = false
  let profile = false
  let pictured = false
  const size = { width: 0, height: 0 }
  for (let at = 8; ; ) {
    count()
    if (at + 12 > b.length) {
      throw new BadPhoto()
    }
    const length = view.getUint32(at)
    const name = textAt(b, at + 4, 4)
    const end = at + 12 + length
    if (end > b.length || (at === 8) !== (name === 'IHDR')) {
      throw new BadPhoto()
    }
    if (name === 'IHDR') {
      if (length !== 13) {
        throw new BadPhoto()
      }
      size.width = view.getUint32(16)
      size.height = view.getUint32(20)
      const [depth = 0, colours = 0] = b.subarray(24, 26)
      if (
        !size.width ||
        !size.height ||
        !DEPTHS[colours]?.includes(depth) ||
        view.getUint32(29) !== crc32(b.subarray(12, 29))
      ) {
        throw new BadPhoto()
      }
    } else if (name === 'IEND') {
      if (!pictured) {
        throw new BadPhoto()
      }
      pieces.add(
        orientation === null ? null : pngPart('eXIf', upright(orientation)),
        pngPart('IEND', new Uint8Array()),
      )
      return {
        type: 'image/png',
        bytes: pieces.joined(),
        ...size,
        moves,
        agrees: true,
        profile,
      }
    } else if (name === 'eXIf') {
      orientation ??= orientationIn(b.subarray(at + 8, at + 8 + length))
    }
    pictured ||= name === 'IDAT'
    moves ||= name === 'acTL'
    // It is packed, so not looked into: none counts as a standard one.
    const isProfile = name === 'iCCP'
    profile ||= isProfile && anyProfile
    const most = Object.hasOwn(PNG_PARTS, name) ? PNG_PARTS[name] : undefined
    if (most !== undefined && (!isProfile || anyProfile)) {
      if (length > most) {
        throw new BadPhoto()
      }
      pieces.keep(at, end)
    }
    at = end
  }
}

const little = (n: number) => four(n).reverse()

type Chunk = { name: string; from: number; to: number; data: Bytes }

/** The parts of a RIFF file from `from` to `to`. */
function* chunks(b: Bytes, from: number, to: number, count: () => void) {
  const view = viewOf(b)
  for (let at = from; at < to; ) {
    count()
    const length = at + 8 > to ? ANY : view.getUint32(at + 4, true)
    if (at + 8 + length > to) {
      throw new BadPhoto()
    }
    const end = Math.min(at + 8 + length + (length % 2), to)
    yield {
      name: textAt(b, at, 4),
      from: at,
      to: end,
      data: b.subarray(at + 8, at + 8 + length),
    } satisfies Chunk
    at = end
  }
}

const HAS_PROFILE = 0x20
const HAS_EXIF = 0x08
const HAS_XMP = 0x04

/** How large a still picture is, by its own header. */
const webpSize = ({ name, data }: Chunk) => {
  const view = viewOf(data)
  if (
    name === 'VP8 ' &&
    data.length > 10 &&
    textAt(data, 3, 3) === '\x9d\x01\x2a'
  ) {
    return {
      width: view.getUint16(6, true) & 0x3fff,
      height: view.getUint16(8, true) & 0x3fff,
    }
  }
  if (name === 'VP8L' && data.length > 5 && data[0] === 0x2f) {
    const bits = view.getUint32(1, true)
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
  }
  throw new BadPhoto()
}

const webp = (b: Bytes, anyProfile: boolean): Photo => {
  const count = counter()
  const total = viewOf(b).getUint32(4, true) + 8
  if (total > b.length || total < 20) {
    throw new BadPhoto()
  }
  const body = new Pieces(b)
  let size: { width: number; height: number } | null = null
  let extended: Bytes | null = null
  let canvas = { width: 0, height: 0 }
  let icc: Chunk | null = null
  let orientation: number | null = null
  let moves = false
  let pictures = 0
  for (const chunk of chunks(b, 12, total, count)) {
    const { name, from, to, data } = chunk
    if (name === 'VP8X') {
      if (data.length !== 10 || extended) {
        throw new BadPhoto()
      }
      extended = data.slice()
      const view = viewOf(data)
      canvas = {
        width: (view.getUint32(4, true) & 0xffffff) + 1,
        height: (view.getUint32(6, true) >>> 8) + 1,
      }
    } else if (name === 'ICCP') {
      icc ??= chunk
    } else if (name === 'EXIF') {
      // Some write it with the name that JPEG has before it.
      orientation ??= orientationIn(
        starts(data, EXIF) ? data.subarray(EXIF.length) : data,
      )
    } else if (name === 'ANMF') {
      moves = true
      const frame = new Pieces(b)
      let whole = true
      for (const part of chunks(b, from + 24, from + 8 + data.length, count)) {
        if (['ALPH', 'VP8 ', 'VP8L'].includes(part.name)) {
          frame.keep(part.from, part.to)
        } else {
          whole = false
        }
      }
      if (data.length < 16) {
        throw new BadPhoto()
      }
      if (whole) {
        body.keep(from, to)
      } else {
        body.add(
          join(ascii('ANMF'), little(frame.size + 16), data.subarray(0, 16)),
        )
        body.addAll(frame)
        body.add(frame.size % 2 ? new Uint8Array(1) : null)
      }
    } else if (name === 'VP8 ' || name === 'VP8L') {
      size ??= webpSize(chunk)
      pictures += 1
      body.keep(from, to)
    } else if (name === 'ALPH' || name === 'ANIM') {
      body.keep(from, to)
    }
  }
  if (!size && !(moves && extended)) {
    throw new BadPhoto()
  }
  const plain = icc && plainProfile(icc.data)
  const other = icc !== null && plain === undefined
  const start = new Pieces(b)
  const end = new Pieces(b)
  if (extended) {
    const profile = plain || (other && anyProfile)
    extended[0] =
      ((extended[0] ?? 0) & ~(HAS_EXIF | HAS_XMP | HAS_PROFILE)) |
      (orientation ? HAS_EXIF : 0) |
      (profile ? HAS_PROFILE : 0)
    start.add(join(ascii('VP8X'), little(10), extended))
    if (plain) {
      start.add(join(ascii('ICCP'), little(plain.length), plain))
    } else if (other && anyProfile && icc) {
      start.add({ from: icc.from, to: icc.to })
    }
    if (orientation) {
      const exif = upright(orientation)
      end.add(join(ascii('EXIF'), little(exif.length), exif))
    }
  }
  const all = new Pieces(b)
  const length = 4 + start.size + body.size + end.size
  all.add(join(ascii('RIFF'), little(length), ascii('WEBP')))
  all.addAll(start)
  all.addAll(body)
  all.addAll(end)
  return {
    type: 'image/webp',
    bytes: all.joined(),
    ...(moves || !size ? canvas : size),
    moves,
    agrees:
      pictures === 1 &&
      (!extended ||
        (size?.width === canvas.width && size.height === canvas.height)),
    profile: other && anyProfile && extended !== null,
  }
}

/** Bytes by which `isPhoto` can tell. */
export const PHOTO_START = 12

const KINDS: [(b: Bytes) => boolean, (b: Bytes, any: boolean) => Photo][] = [
  [(b) => starts(b, [0xff, 0xd8, 0xff]), jpeg],
  [(b) => starts(b, PNG), png],
  [(b) => textAt(b, 0, 4) === 'RIFF' && textAt(b, 8, 4) === 'WEBP', webp],
]

/** Whether something begins as one of the photos that `cleaned` takes. */
export const isPhoto = (start: Bytes) => KINDS.some(([is]) => is(start))

/**
 * A photo without what it says about itself, or null if it is no photo. It is
 * made in the memory of what is given. Without `anyProfile` a colour profile that
 * isn't a standard one goes too, and its colours may look a little different.
 */
export const cleaned = (b: Bytes, anyProfile = true): Photo | null => {
  const [, read] = KINDS.find(([is]) => is(b)) ?? []
  return read ? read(b, anyProfile) : null
}
