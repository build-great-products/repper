// Small photos with hidden details, made by hand.

export const text = (s: string) => Uint8Array.from(new TextEncoder().encode(s))
export const join = (...parts: (Uint8Array | number[])[]) =>
  Uint8Array.from(parts.flatMap((p) => [...p]))
export const SECRET = 'GPS 41.2865S 174.7762E'

/** EXIF data with an orientation (little-endian) and a secret at its end. */
export const exif = (orientation: number) =>
  join(
    [0x49, 0x49, 42, 0, 8, 0, 0, 0, 2, 0],
    // Its maker, then the orientation.
    [0x0f, 0x01, 2, 0, 4, 0, 0, 0, 65, 66, 67, 0],
    [0x12, 0x01, 3, 0, 1, 0, 0, 0, orientation, 0, 0, 0],
    [0, 0, 0, 0],
    text(SECRET),
  )
/** What is left of it. */
export const only = (orientation: number) =>
  // biome-ignore format: a header, one entry, and no more after it
  join([0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0])

export const seg = (marker: number, data: Uint8Array) =>
  join([0xff, marker, (data.length + 2) >> 8, (data.length + 2) & 255], data)
/** A frame of one colour. */
export const frame = (width = 40, height = 30) =>
  seg(
    0xc2,
    join([
      8,
      height >> 8,
      height & 255,
      width >> 8,
      width & 255,
      1,
      1,
      0x11,
      0,
    ]),
  )
const SCAN = [0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56]

/** A plain one with these parts before its picture. */
export const jpegWith = (...parts: Uint8Array[]) =>
  join(
    [0xff, 0xd8],
    ...parts,
    frame(),
    seg(0xda, text('scan')),
    SCAN,
    [0xff, 0xd9],
  )
/** An ICC profile as a part of a JPEG. */
export const icc = (profile: Uint8Array) =>
  seg(0xe2, join(text('ICC_PROFILE\0'), [1, 1], profile))

export const jpeg = (orientation = 6) =>
  join(
    [0xff, 0xd8],
    seg(0xe0, join(text('JFIF\0'), [1, 1, 0, 0, 1, 0, 1, 1, 1], text('THUMB'))),
    seg(0xe1, join(text('Exif\0\0'), exif(orientation))),
    seg(0xe1, text(`http://ns.adobe.com/xap/1.0/\0<x>${SECRET}</x>`)),
    seg(0xed, text(`Photoshop 3.0\0${SECRET}`)),
    seg(0xe2, text('ICC_PROFILE\0\u0001\u0001colours')),
    seg(0xe2, text(`MPF\0${SECRET}`)),
    seg(0xfe, text(SECRET)),
    seg(0xdb, text('table')),
    frame(),
    seg(0xda, text('scan')),
    SCAN,
    // A second scan, with a comment between them.
    seg(0xfe, text(SECRET)),
    [0xff],
    seg(0xda, text('again')),
    SCAN,
    [0xff, 0xd9],
    // Another picture after the end, as phones do.
    [0xff, 0xd8],
    text(SECRET),
  )
export const cleanJpeg = (orientation = 6) =>
  join(
    [0xff, 0xd8],
    seg(0xe0, join(text('JFIF\0'), [1, 1, 0, 0, 1, 0, 1, 0, 0])),
    orientation > 1 ? seg(0xe1, join(text('Exif\0\0'), only(orientation))) : [],
    seg(0xe2, text('ICC_PROFILE\0\u0001\u0001colours')),
    seg(0xdb, text('table')),
    frame(),
    seg(0xda, text('scan')),
    SCAN,
    seg(0xda, text('again')),
    SCAN,
    [0xff, 0xd9],
  )

const four = (n: number) => [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255]
const crc = (b: Uint8Array) => {
  let c = -1
  for (const byte of b) {
    c ^= byte
    for (let i = 0; i < 8; i++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0)
    }
  }
  return ~c >>> 0
}
export const pngPart = (name: string, data: Uint8Array) => {
  const named = join(text(name), data)
  return join(four(data.length), named, four(crc(named)))
}
export const PNG = [0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]
export const png = () =>
  join(
    PNG,
    pngPart('IHDR', join(four(40), four(30), [8, 2, 0, 0, 0])),
    pngPart('tEXt', text(`Comment\0${SECRET}`)),
    pngPart('iTXt', text(`XML:com.adobe.xmp\0${SECRET}`)),
    pngPart('eXIf', exif(3)),
    pngPart('tIME', text('1234567')),
    pngPart('prVt', text(SECRET)),
    pngPart('IDAT', text('picture')),
    pngPart('IEND', text('')),
    text(SECRET),
  )
export const cleanPng = () =>
  join(
    PNG,
    pngPart('IHDR', join(four(40), four(30), [8, 2, 0, 0, 0])),
    pngPart('IDAT', text('picture')),
    pngPart('eXIf', only(3)),
    pngPart('IEND', text('')),
  )

export const chunk = (name: string, data: Uint8Array) =>
  join(
    text(name),
    four(data.length).reverse(),
    data,
    data.length % 2 ? [0] : [],
  )
/** A still picture, 40 by 30. */
export const vp8 = () =>
  join([0, 0, 0, 0x9d, 0x01, 0x2a, 40, 0, 30, 0], text('picture'))
export const riff = (...parts: Uint8Array[]) =>
  chunk('RIFF', join(text('WEBP'), ...parts))
export const webp = () =>
  join(
    riff(
      chunk('VP8X', join([0x3c, 0, 0, 0], [1, 0, 0, 1, 0, 0])),
      chunk('ICCP', text('colours')),
      chunk('VP8 ', vp8()),
      chunk('EXIF', exif(8)),
      chunk('XMP ', text(SECRET)),
      chunk('ABCD', text(SECRET)),
    ),
    text(SECRET),
  )
export const cleanWebp = () =>
  riff(
    chunk('VP8X', join([0x38, 0, 0, 0], [1, 0, 0, 1, 0, 0])),
    chunk('ICCP', text('colours')),
    chunk('VP8 ', vp8()),
    chunk('EXIF', only(8)),
  )
