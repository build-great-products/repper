// Takes what a photo says about where, when and with what it was made out of
// JPEG, PNG and WebP files. The picture itself isn't touched, nor decoded: these
// formats are lists of parts, of which only those that a picture needs are
// copied. What isn't known is left out, and so is all that comes after the end,
// where phones put a second picture or a video with a place of its own.
//
// Which way up it goes is in the same part as the place (EXIF), so a new one is
// written that says that and nothing else. Colour profiles stay: without them
// colours change.

type Bytes = Uint8Array<ArrayBuffer>
type Photo = { type: string; bytes: Bytes }

/** One that begins as a photo, and can't be read to its end. */
export class BadPhoto extends Error {}

const ascii = (text: string): Bytes =>
  Uint8Array.from(new TextEncoder().encode(text))
const textAt = (b: Bytes, at: number, length: number) =>
  String.fromCharCode(...b.subarray(at, at + length))
const starts = (b: Bytes, with_: ArrayLike<number>) =>
  Array.from(with_).every((v, i) => b[i] === v)

const joined = (parts: Bytes[]) => {
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const part of parts) {
    all.set(part, at)
    at += part.length
  }
  return all
}

const viewOf = (b: Bytes) => new DataView(b.buffer, b.byteOffset, b.byteLength)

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
  new Uint8Array([
    0x4d, 0x4d, 0, 42, 0, 0, 0, 8,
    0, 1,
    0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0,
    0, 0, 0, 0,
  ])

const EXIF = ascii('Exif\0\0')

const segment = (marker: number, data: Bytes) =>
  joined([
    new Uint8Array([
      0xff,
      marker,
      (data.length + 2) >> 8,
      (data.length + 2) & 255,
    ]),
    data,
  ])

/** What to keep of one of a JPEG's segments, if anything. */
const kept = (marker: number, data: Bytes) => {
  if (marker === 0xe0) {
    // Without the small picture that may be in it.
    return textAt(data, 0, 5) === 'JFIF\0' && data.length >= 14
      ? joined([data.subarray(0, 12), new Uint8Array(2)])
      : null
  }
  if (marker === 0xe2) {
    return textAt(data, 0, 12) === 'ICC_PROFILE\0' ? data : null
  }
  // How its colours are stored.
  if (marker === 0xee) {
    return textAt(data, 0, 5) === 'Adobe' ? data.subarray(0, 12) : null
  }
  // Other makers' parts, and comments.
  return (marker > 0xe0 && marker <= 0xef) || marker === 0xfe ? null : data
}

const jpeg = (b: Bytes) => {
  const head: Bytes[] = []
  const rest: Bytes[] = []
  let orientation: number | null = null
  let scanned = false
  let at = 2
  for (;;) {
    if (b[at] !== 0xff) {
      throw new BadPhoto()
    }
    // Any number of these may stand before a marker.
    while (b[at + 1] === 0xff) {
      at += 1
    }
    const marker = b[at + 1]
    if (marker === undefined) {
      // Cut off right after a scan: programs show those too.
      break
    }
    if (marker === 0xd9) {
      break
    }
    const length = ((b[at + 2] ?? 0) << 8) | (b[at + 3] ?? 0)
    const end = at + 2 + length
    // Only what has a length: tables, frames, scans and makers' parts.
    if (marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd8) || length < 2) {
      throw new BadPhoto()
    }
    if (end > b.length) {
      throw new BadPhoto()
    }
    const data = b.subarray(at + 4, end)
    if (marker === 0xe1 && starts(data, EXIF)) {
      orientation ??= orientationIn(data.subarray(EXIF.length))
    }
    const keep = kept(marker, data)
    if (keep) {
      // A JFIF part has to come first.
      const to = marker === 0xe0 && !rest.length ? head : rest
      to.push(segment(marker, keep))
    }
    at = end
    if (marker === 0xda) {
      // The picture itself, up to the next marker that isn't part of it.
      scanned = true
      let next = b.indexOf(0xff, at)
      while (
        next >= 0 &&
        (b[next + 1] === 0 ||
          ((b[next + 1] ?? 0) >= 0xd0 && (b[next + 1] ?? 0) <= 0xd7))
      ) {
        next = b.indexOf(0xff, next + 2)
      }
      const until = next < 0 ? b.length : next
      rest.push(b.subarray(at, until))
      at = until
      if (next < 0) {
        break
      }
    }
  }
  if (!scanned) {
    throw new BadPhoto()
  }
  return joined([
    b.subarray(0, 2),
    ...head,
    ...(orientation
      ? [segment(0xe1, joined([EXIF, upright(orientation)]))]
      : []),
    ...rest,
    new Uint8Array([0xff, 0xd9]),
  ])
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

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
/** The picture, its colours and size, and how it moves. */
const PNG_PARTS =
  'IHDR PLTE IDAT IEND tRNS cHRM gAMA iCCP sBIT sRGB cICP mDCV cLLI bKGD pHYs acTL fcTL fdAT'.split(
    ' ',
  )

const png = (b: Bytes) => {
  const view = viewOf(b)
  const parts = [b.subarray(0, 8)]
  let orientation: number | null = null
  for (let at = 8; ; ) {
    if (at + 12 > b.length) {
      throw new BadPhoto()
    }
    const length = view.getUint32(at)
    const name = textAt(b, at + 4, 4)
    const end = at + 12 + length
    if (end > b.length || (at === 8 && name !== 'IHDR')) {
      throw new BadPhoto()
    }
    if (name === 'eXIf') {
      orientation ??= orientationIn(b.subarray(at + 8, at + 8 + length))
    }
    if (name === 'IEND') {
      if (orientation) {
        const data = joined([ascii('eXIf'), upright(orientation)])
        const part = new Uint8Array(data.length + 8)
        part.set(data, 4)
        viewOf(part).setUint32(0, data.length - 4)
        viewOf(part).setUint32(data.length + 4, crc32(data))
        parts.push(part)
      }
      parts.push(b.subarray(at, end))
      return joined(parts)
    }
    if (PNG_PARTS.includes(name)) {
      parts.push(b.subarray(at, end))
    }
    at = end
  }
}

/** The parts of a RIFF file from `at` on: each its name, and where it is. */
const chunks = (b: Bytes, from: number) => {
  const view = viewOf(b)
  const found: { name: string; data: Bytes }[] = []
  for (let at = from; at < b.length; ) {
    if (at + 8 > b.length) {
      throw new BadPhoto()
    }
    const length = view.getUint32(at + 4, true)
    if (at + 8 + length > b.length) {
      throw new BadPhoto()
    }
    found.push({
      name: textAt(b, at, 4),
      data: b.subarray(at + 8, at + 8 + length),
    })
    at += 8 + length + (length % 2)
  }
  return found
}

const chunk = (name: string, data: Bytes) => {
  const part = new Uint8Array(8 + data.length + (data.length % 2))
  part.set(ascii(name))
  viewOf(part).setUint32(4, data.length, true)
  part.set(data, 8)
  return part
}

const HAS_EXIF = 0x08
const HAS_XMP = 0x04

const webp = (b: Bytes) => {
  const size = viewOf(b).getUint32(4, true)
  if (size + 8 > b.length || size < 12) {
    throw new BadPhoto()
  }
  const all = chunks(b.subarray(0, size + 8), 12)
  const exif = all.find((c) => c.name === 'EXIF')?.data
  // Some write it with the name that JPEG has before it.
  const orientation =
    exif &&
    orientationIn(starts(exif, EXIF) ? exif.subarray(EXIF.length) : exif)
  const extended = all.some((c) => c.name === 'VP8X')
  if (!all.some((c) => ['VP8 ', 'VP8L', 'ANMF'].includes(c.name))) {
    throw new BadPhoto()
  }
  const parts = all.flatMap(({ name, data }) => {
    if (name === 'VP8X') {
      const flags = Uint8Array.from(data)
      flags[0] =
        ((flags[0] ?? 0) & ~(HAS_EXIF | HAS_XMP)) | (orientation ? HAS_EXIF : 0)
      return [chunk(name, flags)]
    }
    if (name === 'ANMF') {
      const frame = chunks(data, 16)
        .filter((c) => ['ALPH', 'VP8 ', 'VP8L'].includes(c.name))
        .map((c) => chunk(c.name, c.data))
      return [chunk(name, joined([data.subarray(0, 16), ...frame]))]
    }
    return ['VP8 ', 'VP8L', 'ALPH', 'ANIM', 'ICCP'].includes(name)
      ? [chunk(name, data)]
      : []
  })
  if (extended && orientation) {
    parts.push(chunk('EXIF', upright(orientation)))
  }
  return chunk('RIFF', joined([ascii('WEBP'), ...parts]))
}

/** A photo without what it says about itself, or null if it is no photo. */
export const cleaned = (b: Bytes): Photo | null => {
  if (starts(b, [0xff, 0xd8, 0xff])) {
    return { type: 'image/jpeg', bytes: jpeg(b) }
  }
  if (starts(b, PNG)) {
    return { type: 'image/png', bytes: png(b) }
  }
  if (textAt(b, 0, 4) === 'RIFF' && textAt(b, 8, 4) === 'WEBP') {
    return { type: 'image/webp', bytes: webp(b) }
  }
  return null
}
