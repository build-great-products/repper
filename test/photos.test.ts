import { describe, expect, it } from 'vitest'
import { BadPhoto, cleaned, MAX_PARTS } from '../src/photos.ts'
import { plainProfile } from '../src/profiles.ts'
import {
  chunk,
  cleanJpeg,
  cleanPng,
  cleanWebp,
  frame,
  icc,
  join,
  jpeg,
  jpegWith,
  PNG,
  png,
  pngPart,
  riff,
  SECRET,
  seg,
  text,
  vp8,
  webp,
} from './photo-files.ts'

const has = (bytes: Uint8Array, words: string) =>
  new TextDecoder('latin1').decode(bytes).includes(words)

it.each([
  ['image/jpeg', jpeg(), cleanJpeg()],
  ['image/png', png(), cleanPng()],
  ['image/webp', webp(), cleanWebp()],
])(
  'takes all but the picture, its colours and which way up out of %s',
  (type, given, left) => {
    expect(has(given, SECRET)).toBe(true)
    const photo = cleaned(given.slice())
    expect(photo?.type).toBe(type)
    expect(photo?.bytes).toEqual(left)
    expect(has(left, SECRET)).toBe(false)
    // Once is enough: what is clean stays as it is.
    expect(cleaned(left.slice())?.bytes).toEqual(left)
  },
)

it('says nothing of which way up if that is as it lies', () => {
  for (const orientation of [0, 1, 9]) {
    expect(cleaned(jpeg(orientation))?.bytes).toEqual(cleanJpeg(1))
  }
})

it('refuses a photo that it can’t read to its end', () => {
  // Cut off anywhere before its picture, or in the middle of a part.
  for (const [given, until] of [
    [jpeg(), 150],
    [png(), png().length - SECRET.length - 1],
    [webp(), webp().length - SECRET.length - 1],
  ] as const) {
    for (let end = 14; end < until; end++) {
      expect(() => cleaned(given.slice(0, end)), `${end}`).toThrow(BadPhoto)
    }
  }
})

it('takes a JPEG that ends without its mark', () => {
  const left = cleanJpeg()
  expect(cleaned(left.slice(0, -2))?.bytes).toEqual(left)
})

it('survives EXIF that points anywhere', () => {
  const given = jpeg()
  const at = 2 + 4 + 14 + 5 + 4 + 6
  for (let i = at; i < at + 40; i++) {
    for (const value of [0, 0x7f, 0xff]) {
      const bad = given.slice()
      bad[i] = value
      expect(has(cleaned(bad)?.bytes ?? new Uint8Array(), SECRET)).toBe(false)
    }
  }
})

it('leaves everything else alone', () => {
  for (const other of ['%PDF-1.7', 'RIFF1234WAVE', 'GIF89a', '', 'x']) {
    expect(cleaned(text(other))).toBeNull()
  }
})

it('finds how large a picture is, and whether it moves', () => {
  for (const photo of [jpeg(), png(), webp()]) {
    expect(cleaned(photo)).toMatchObject({
      width: 40,
      height: 30,
      moves: false,
    })
  }
  const canvas = chunk('VP8X', join([2, 0, 0, 0], [99, 0, 0, 49, 0, 0]))
  const moving = riff(
    canvas,
    chunk('ANIM', text('123456')),
    chunk(
      'ANMF',
      join(
        text('0123456789abcdef'),
        chunk('ABCD', text(SECRET)),
        chunk('VP8 ', vp8()),
      ),
    ),
  )
  const left = cleaned(moving)
  expect(left).toMatchObject({ width: 100, height: 50, moves: true })
  expect(left?.bytes).toEqual(
    riff(
      canvas,
      chunk('ANIM', text('123456')),
      chunk('ANMF', join(text('0123456789abcdef'), chunk('VP8 ', vp8()))),
    ),
  )
})

it('refuses a PNG that ends within its first part', () => {
  for (const data of ['', 'ab', '0123']) {
    const short = join(PNG, pngPart('IHDR', text(data)))
    expect(() => cleaned(short)).toThrow(BadPhoto)
  }
})

it('refuses one without a frame that can be', () => {
  const scan = seg(0xda, text('scan'))
  for (const bad of [
    join([0xff, 0xd8], scan, [0xff, 0xd9]),
    join([0xff, 0xd8], frame(0, 10), scan, [0xff, 0xd9]),
    join([0xff, 0xd8], frame(), frame(), scan, [0xff, 0xd9]),
    join([0xff, 0xd8], seg(0xc0, text('frame')), scan, [0xff, 0xd9]),
    join(PNG, pngPart('IHDR', new Uint8Array(13)), pngPart('IEND', text(''))),
    riff(chunk('VP8 ', text('no key frame'))),
  ]) {
    expect(() => cleaned(bad)).toThrow(BadPhoto)
  }
})

it('keeps nothing in the parts that have no meaning', () => {
  const odd = [0xc8, 0xde, 0xdf, 0xf0, 0xfd, 0xe5].map((m) =>
    seg(m, text(SECRET)),
  )
  const left = cleaned(jpegWith(...odd))?.bytes ?? new Uint8Array()
  expect(left).toEqual(jpegWith())
  const end = join(
    png().slice(0, -SECRET.length - 12),
    pngPart('IEND', text(SECRET)),
  )
  expect(cleaned(end)?.bytes).toEqual(cleanPng())
})

/** A profile with these colorants and one curve, and a serial number in it. */
const profile = (colorants: number[], curve: Uint8Array) => {
  const word = (n: number) => [n >> 24, n >> 16, n >> 8, n].map((v) => v & 255)
  const xyz = (at: number) =>
    join(
      text('XYZ '),
      word(0),
      ...colorants.slice(at, at + 3).map((n) => word(Math.round(n * 65536))),
    )
  const parts = [xyz(0), xyz(3), xyz(6), curve, text(`mmod ${SECRET}`)]
  const names = ['rXYZ', 'gXYZ', 'bXYZ', 'rTRC', 'gTRC', 'bTRC', 'mmod']
  const start = 132 + names.length * 12
  const at = (i: number) =>
    start + parts.slice(0, i).reduce((n, p) => n + p.length, 0)
  const places = [0, 1, 2, 3, 3, 3, 4]
  const head = new Uint8Array(128)
  head.set(text('mntrRGB XYZ '), 12)
  return join(
    head,
    word(names.length),
    ...names.map((name, i) =>
      join(
        text(name),
        word(at(places[i] ?? 0)),
        word(parts[places[i] ?? 0]?.length ?? 0),
      ),
    ),
    ...parts,
  )
}
const gamma = (g: number) =>
  join(
    text('curv'),
    [0, 0, 0, 0, 0, 0, 0, 1, Math.floor(g), Math.round((g % 1) * 256)],
    [0, 0],
  )
/** The curve of sRGB as a table, as older profiles have it. */
const table = () => {
  const n = 1024
  const values = Array.from({ length: n }, (_, i) => {
    const x = i / (n - 1)
    return Math.round(
      65535 * (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4),
    )
  })
  return join(
    text('curv'),
    [0, 0, 0, 0, 0, 0, n >> 8, n & 255],
    values.flatMap((v) => [v >> 8, v & 255]),
  )
}
const SRGB = [
  0.4361, 0.2225, 0.0139, 0.3851, 0.7169, 0.0971, 0.1431, 0.0606, 0.7141,
]
const P3 = [
  0.5151, 0.2412, -0.0011, 0.292, 0.6922, 0.0419, 0.1571, 0.0666, 0.7841,
]
const ADOBE = [
  0.6097, 0.3111, 0.0195, 0.2053, 0.6257, 0.0609, 0.1492, 0.0632, 0.7446,
]
const DISPLAY = [
  0.4861, 0.2325, 0.0039, 0.3351, 0.7069, 0.0771, 0.1431, 0.0606, 0.7441,
]

describe('a colour profile', () => {
  it('that is a standard one gives way to ours, which says the same', () => {
    expect(plainProfile(profile(SRGB, table()))).toBeNull()
    const ours = [profile(P3, table()), profile(ADOBE, gamma(2.2))].map(
      plainProfile,
    )
    for (const [i, plain] of ours.entries()) {
      expect(has(plain ?? new Uint8Array(), SECRET)).toBe(false)
      // Ours is known by the same numbers.
      expect(plainProfile(plain as Uint8Array<ArrayBuffer>)).toEqual(plain)
      const photo = cleaned(
        jpegWith(icc(profile(i ? ADOBE : P3, i ? gamma(2.2) : table()))),
      )
      expect(photo?.profile).toBe(false)
      expect(photo?.bytes).toEqual(jpegWith(icc(plain as Uint8Array)))
    }
    expect(cleaned(jpegWith(icc(profile(SRGB, table()))))?.bytes).toEqual(
      jpegWith(),
    )
  })

  it('that is any other stays, unless it is to go', () => {
    for (const other of [
      profile(DISPLAY, table()),
      profile(P3, gamma(1.8)),
      text('no profile'),
      new Uint8Array(200),
    ]) {
      expect(plainProfile(other)).toBeUndefined()
      const given = jpegWith(icc(other))
      expect(cleaned(given.slice())).toMatchObject({
        bytes: given,
        profile: true,
      })
      expect(cleaned(given.slice(), false)).toMatchObject({
        bytes: jpegWith(),
        profile: false,
      })
    }
    const has13 = (part: Uint8Array) =>
      join(
        PNG,
        pngPart('IHDR', join([0, 0, 0, 1, 0, 0, 0, 1], [8, 2, 0, 0, 0])),
        part,
        pngPart('IDAT', text('x')),
        pngPart('IEND', text('')),
      )
    const named = has13(pngPart('iCCP', text(`Color LCD ${SECRET}`)))
    expect(cleaned(named.slice())).toMatchObject({
      bytes: named,
      profile: true,
    })
    expect(cleaned(named.slice(), false)?.bytes).toEqual(
      has13(new Uint8Array()),
    )
    const flat = riff(
      chunk('VP8X', join([0x20, 0, 0, 0], [39, 0, 0, 29, 0, 0])),
      chunk('ICCP', profile(DISPLAY, table())),
      chunk('VP8 ', vp8()),
    )
    expect(cleaned(flat.slice(), false)?.bytes).toEqual(
      riff(
        chunk('VP8X', join([0, 0, 0, 0], [39, 0, 0, 29, 0, 0])),
        chunk('VP8 ', vp8()),
      ),
    )
  })
})

describe('a photo made to be costly', () => {
  const SIZE = 2_000_000
  const full = (start: Uint8Array, part: Uint8Array) => {
    const all = new Uint8Array(SIZE)
    all.set(start)
    for (let at = start.length; at + part.length <= SIZE; at += part.length) {
      all.set(part, at)
    }
    return all
  }
  const sized = (b: Uint8Array<ArrayBuffer>, at: number, less: number) => {
    new DataView(b.buffer).setUint32(at, b.length - less, true)
    return b
  }
  const ihdr = png().slice(0, 33)

  it.each([
    ['tables', () => full(join([0xff, 0xd8]), seg(0xdb, text('')))],
    ['scans', () => full(join([0xff, 0xd8], frame()), seg(0xda, text('')))],
    ['parts that go', () => full(join([0xff, 0xd8]), seg(0xe5, text('')))],
    ['PNG parts', () => full(ihdr, pngPart('IDAT', text('')))],
    ['WebP parts', () => sized(full(riff(), chunk('ALPH', text(''))), 4, 8)],
    [
      'parts of a frame',
      () =>
        sized(
          sized(
            full(
              join(riff(), text('ANMF'), new Uint8Array(20)),
              chunk('ALPH', text('')),
            ),
            4,
            8,
          ),
          16,
          20,
        ),
    ],
  ])('of millions of %s is refused after the first', (_, make) => {
    const photo = make()
    let seen = 0
    const real = photo.subarray.bind(photo)
    photo.subarray = (...args) => {
      seen += 1
      return real(...args)
    }
    expect(() => cleaned(photo)).toThrow(BadPhoto)
    // What memory it takes is in proportion to that.
    expect(seen).toBeLessThan(3 * MAX_PARTS)
  })

  it('is done in the memory it is in, a common one all the more', () => {
    const start = jpeg().slice(0, -SECRET.length - 4)
    const photo = full(start, join([0x11, 0x22, 0xff, 0x00]))
    photo.set([0xff, 0xd9], photo.length - 2)
    const left = cleaned(photo)
    expect(left?.bytes.buffer).toBe(photo.buffer)
    expect(left?.bytes.slice(-2)).toEqual(join([0xff, 0xd9]))
    // As many parts as a large PNG written 8 KB at a time has.
    const many = join(ihdr)
    const data = pngPart('IDAT', new Uint8Array(8192))
    const large = new Uint8Array(ihdr.length + 1200 * data.length + 12)
    large.set(many)
    for (let i = 0; i < 1200; i++) {
      large.set(data, ihdr.length + i * data.length)
    }
    large.set(pngPart('IEND', text('')), large.length - 12)
    const same = large.slice()
    const { bytes } = cleaned(large) ?? { bytes: new Uint8Array() }
    expect(bytes.length).toBe(same.length)
    expect(bytes.every((v, i) => v === same[i])).toBe(true)
  })
})
