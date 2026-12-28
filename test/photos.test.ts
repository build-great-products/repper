import { expect, it } from 'vitest'
import { BadPhoto, cleaned } from '../src/photos.ts'
import {
  cleanJpeg,
  cleanPng,
  cleanWebp,
  jpeg,
  png,
  SECRET,
  text,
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
    const photo = cleaned(given)
    expect(photo?.type).toBe(type)
    expect(photo?.bytes).toEqual(left)
    expect(has(left, SECRET)).toBe(false)
    // Once is enough: what is clean stays as it is.
    expect(cleaned(left)?.bytes).toEqual(left)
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
