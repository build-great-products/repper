// Colour profiles (ICC) in photos. One says how to read a picture's colours, and
// often more: a screenshot from a Mac has that of its display, with the model,
// the serial number and the day it was measured, and measured colours are a
// fingerprint by themselves.
//
// Nearly every photo has one of three standard spaces, in one of many wordings.
// Such a profile is replaced by ours, which says the same of the colours and
// nothing else. For sRGB none is needed: that is what a picture without one is.

type Bytes = Uint8Array<ArrayBuffer>
type Curve = (value: number) => number
type Space = { name: string; colorants: number[]; curve: Curve }

/** The curve of sRGB, as the numbers of ICC's kind 3. */
const SRGB = [2.4, 1 / 1.055, 0.055 / 1.055, 1 / 12.92, 0.04045]
const ADOBE = [2.19921875]

/** A curve by those numbers: `kind` 0 is x^g; the others add a straight start. */
const curveOf =
  (
    kind: number,
    [g = 1, a = 1, b = 0, c = 0, d = 0, e = 0, f = 0]: number[],
  ): Curve =>
  (x) => {
    const power = Math.max(a * x + b, 0) ** g
    switch (kind) {
      case 0:
        return x ** g
      case 1:
        return x >= -b / a ? power : 0
      case 2:
        return x >= -b / a ? power + c : c
      case 3:
        return x >= d ? power : c * x
      default:
        return x >= d ? power + e : c * x + f
    }
  }

/** Red, green and blue at their fullest, as X, Y and Z for ICC's D50 white. */
const SPACES: Space[] = [
  {
    name: 'sRGB',
    colorants: [
      0.4361, 0.2225, 0.0139, 0.3851, 0.7169, 0.0971, 0.1431, 0.0606, 0.7141,
    ],
    curve: curveOf(3, SRGB),
  },
  {
    name: 'Display P3',
    colorants: [
      0.5151, 0.2412, -0.0011, 0.292, 0.6922, 0.0419, 0.1571, 0.0666, 0.7841,
    ],
    curve: curveOf(3, SRGB),
  },
  {
    name: 'Adobe RGB',
    colorants: [
      0.6097, 0.3111, 0.0195, 0.2053, 0.6257, 0.0609, 0.1492, 0.0632, 0.7446,
    ],
    curve: curveOf(0, ADOBE),
  },
]

/** How far off the numbers may be: wordings differ by some 0.001. */
const NEAR = 0.003
const NEAR_CURVE = 0.006

const PARAMETERS = [1, 3, 4, 5, 7]

/** Whether the photo's own profile is one of those. Throws if it ends too soon. */
const spaceIn = (icc: Bytes) => {
  const view = new DataView(icc.buffer, icc.byteOffset, icc.byteLength)
  const textAt = (at: number) =>
    String.fromCharCode(...icc.subarray(at, at + 4))
  const fixed = (at: number) => view.getInt32(at) / 65536
  const count = view.getUint32(128)
  if (textAt(16) !== 'RGB ' || textAt(20) !== 'XYZ ' || count > 100) {
    return null
  }
  const tags = new Map<string, number>()
  for (let i = 0; i < count; i++) {
    tags.set(textAt(132 + i * 12), view.getUint32(136 + i * 12))
  }
  const tag = (name: string) => tags.get(name) ?? Number.NaN
  // One with tables of its own may do anything.
  if ([...tags.keys()].some((name) => /^[ABD]2[ABD]\d$/.test(name))) {
    return null
  }
  const colorants = ['rXYZ', 'gXYZ', 'bXYZ'].flatMap((name) =>
    [8, 12, 16].map((at) => fixed(tag(name) + at)),
  )
  const curves = ['rTRC', 'gTRC', 'bTRC'].map((name): Curve => {
    const at = tag(name)
    if (textAt(at) === 'para') {
      const kind = view.getUint16(at + 8)
      const n = PARAMETERS[kind] ?? 0
      return curveOf(
        kind,
        Array.from({ length: n }, (_, i) => fixed(at + 12 + i * 4)),
      )
    }
    if (textAt(at) !== 'curv') {
      return () => Number.NaN
    }
    const n = view.getUint32(at + 8)
    return n === 0
      ? (x) => x
      : n === 1
        ? (x) => x ** (view.getUint16(at + 12) / 256)
        : (x) => view.getUint16(at + 12 + 2 * Math.round(x * (n - 1))) / 65535
  })
  return SPACES.find(
    (space) =>
      space.colorants.every(
        (c, i) => Math.abs(c - (colorants[i] ?? 9)) < NEAR,
      ) &&
      curves.every((curve) =>
        [0, 0.02, 0.2, 0.4, 0.6, 0.8, 1].every(
          (x) => Math.abs(curve(x) - space.curve(x)) < NEAR_CURVE,
        ),
      ),
  )
}

const text = (words: string) => Uint8Array.from(words, (c) => c.charCodeAt(0))
const words = (...numbers: number[]) => {
  const bytes = new Uint8Array(numbers.length * 4)
  const view = new DataView(bytes.buffer)
  numbers.forEach((n, i) => {
    view.setInt32(i * 4, n)
  })
  return bytes
}
const fixed = (...numbers: number[]) =>
  words(...numbers.map((n) => Math.round(n * 65536)))
const join = (parts: Uint8Array[]) =>
  Uint8Array.from(parts.flatMap((p) => [...p]))

/** Text as ICC has it, in English. */
const localized = (said: string) =>
  join([
    text('mluc'),
    words(0, 1, 12),
    text('enUS'),
    words(said.length * 2, 28),
    Uint8Array.from(said, () => 0).length
      ? join([...said].map((c) => Uint8Array.from([0, c.charCodeAt(0)])))
      : new Uint8Array(),
    // To a multiple of four.
    new Uint8Array(said.length % 2 ? 2 : 0),
  ])
const xyz = (...values: number[]) =>
  join([text('XYZ '), words(0), fixed(...values)])

/** What says that colours are in this space, and no more. */
const written = ({ name, colorants }: Space) => {
  const p3 = name === 'Display P3'
  const curve = join([
    text('para'),
    words(0, (p3 ? 3 : 0) << 16),
    fixed(...(p3 ? SRGB : ADOBE)),
  ])
  const parts: [names: string[], data: Uint8Array][] = [
    [['desc'], localized(name)],
    [['cprt'], localized('CC0')],
    [['wtpt'], xyz(0.9642, 1, 0.8249)],
    // From daylight, which these spaces are for, to ICC's white.
    [
      ['chad'],
      join([
        text('sf32'),
        words(0),
        fixed(
          1.0479,
          0.0229,
          -0.0502,
          0.0296,
          0.9905,
          -0.0171,
          -0.0092,
          0.0151,
          0.7517,
        ),
      ]),
    ],
    ...['rXYZ', 'gXYZ', 'bXYZ'].map((tag, i): [string[], Uint8Array] => [
      [tag],
      xyz(...colorants.slice(i * 3, i * 3 + 3)),
    ]),
    [['rTRC', 'gTRC', 'bTRC'], curve],
  ]
  const count = parts.reduce((n, [names]) => n + names.length, 0)
  let at = 132 + count * 12
  const table: Uint8Array[] = []
  for (const [names, data] of parts) {
    for (const tag of names) {
      table.push(text(tag), words(at, data.length))
    }
    at += data.length
  }
  return join([
    words(at, 0, 0x04000000),
    text('mntrRGB XYZ '),
    // A day, the same in all.
    Uint8Array.from([7, 208, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0]),
    text('acsp'),
    words(0, 0, 0, 0, 0, 0, 0),
    fixed(0.9642, 1, 0.8249),
    new Uint8Array(48),
    words(count),
    ...table,
    ...parts.map(([, data]) => data),
  ])
}

const OURS = new Map<string, Bytes>()

/**
 * What to put in place of a profile: ours, nothing (null) where none is needed,
 * or undefined if it is none of the standard ones.
 */
export const plainProfile = (icc: Bytes): Bytes | null | undefined => {
  try {
    const space = spaceIn(icc)
    if (!space || space.name === 'sRGB') {
      return space ? null : undefined
    }
    const ours = OURS.get(space.name) ?? written(space)
    OURS.set(space.name, ours)
    return ours
  } catch {
    return undefined
  }
}
