import { describe, expect, it } from 'vitest'
import { normaliseEmail } from '../src/identity.ts'

describe('one spelling for an address', () => {
  it.each([
    ['Alice@Example.com', 'alice@example.com'],
    [' alice@example.com ', 'alice@example.com'],
    ['alice+repper@example.com', 'alice@example.com'],
    ['alice+a+b@example.com', 'alice@example.com'],
    // Elsewhere a dot can make it someone else's.
    ['a.lice@example.com', 'a.lice@example.com'],
    ['A.L.ice+x@gmail.com', 'alice@gmail.com'],
    ['a.lice@googlemail.com', 'alice@gmail.com'],
    ['a.lice@gmail.com.example.com', 'a.lice@gmail.com.example.com'],
    ['+alice@example.com', '+alice@example.com'],
  ])('%s', (address, one) => {
    expect(normaliseEmail(address)).toBe(one)
  })

  it.each(['', 'alice', '@example.com', 'alice@', 'a@b@c', 'a b@example.com'])(
    'none for "%s"',
    (address) => {
      expect(normaliseEmail(address)).toBeNull()
    },
  )
})
