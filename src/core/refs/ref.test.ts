import { describe, expect, it } from 'vitest'

import { buildRef, CANONICAL_KINDS, isCanonicalKind, parseRef, RefError } from './ref'

describe('parseRef', () => {
  it('splits a reference into its four decoded segments', () => {
    expect(parseRef('rflgd://acme/crm/customer/42')).toEqual({ tenant: 'acme', app: 'crm', kind: 'customer', id: '42' })
    expect(parseRef('rflgd://acme-gmbh/crm-2/invoice_line/a%2Fb%20c%3F')).toEqual({
      tenant: 'acme-gmbh',
      app: 'crm-2',
      kind: 'invoice_line',
      id: 'a/b c?',
    })
  })

  it.each([
    ['another scheme', 'https://acme/crm/customer/42'],
    ['a missing scheme', 'acme/crm/customer/42'],
    ['three segments', 'rflgd://acme/crm/customer'],
    ['five segments', 'rflgd://acme/crm/customer/42/extra'],
    ['a trailing slash', 'rflgd://acme/crm/customer/42/'],
    ['an empty id', 'rflgd://acme/crm/customer/'],
    ['an empty tenant', 'rflgd:///crm/customer/42'],
    ['an upper-case tenant', 'rflgd://Acme/crm/customer/42'],
    ['an underscore in the app key', 'rflgd://acme/crm_app/customer/42'],
    ['an upper-case kind', 'rflgd://acme/crm/Customer/42'],
    ['a dot in the kind', 'rflgd://acme/crm/customer.v2/42'],
    ['a raw space in the id', 'rflgd://acme/crm/customer/4 2'],
    ['a query', 'rflgd://acme/crm/customer/42?x=1'],
    ['a fragment', 'rflgd://acme/crm/customer/42#x'],
    ['a broken percent sequence', 'rflgd://acme/crm/customer/4%ZZ'],
    ['a raw control character in the id', 'rflgd://acme/crm/customer/4\u00012'],
    ['an encoded control character in the id', 'rflgd://acme/crm/customer/4%002'],
    ['an encoded newline in the id', 'rflgd://acme/crm/customer/4%0A2'],
  ])('refuses %s with RefError invalid_ref', (_label, ref) => {
    expect(() => parseRef(ref)).toThrow(RefError)
    expect(() => parseRef(ref)).toThrow(expect.objectContaining({ status: 400, code: 'invalid_ref' }))
  })

  it('refuses a non-string', () => {
    expect(() => parseRef(undefined as unknown as string)).toThrow(RefError)
  })
})

describe('buildRef', () => {
  it('encodes the id and round-trips through parseRef', () => {
    const ref = buildRef({ tenant: 'acme', app: 'crm', kind: 'customer', id: 'K/100 ä?' })
    expect(ref).toBe('rflgd://acme/crm/customer/K%2F100%20%C3%A4%3F')
    expect(parseRef(ref)).toEqual({ tenant: 'acme', app: 'crm', kind: 'customer', id: 'K/100 ä?' })
  })

  it.each([
    ['tenant', { tenant: 'Acme', app: 'crm', kind: 'customer', id: '1' }],
    ['app', { tenant: 'acme', app: '', kind: 'customer', id: '1' }],
    ['kind', { tenant: 'acme', app: 'crm', kind: 'cust omer', id: '1' }],
    ['id', { tenant: 'acme', app: 'crm', kind: 'customer', id: '' }],
    ['id with a control character', { tenant: 'acme', app: 'crm', kind: 'customer', id: 'a\u0000b' }],
  ])('refuses a bad %s', (_segment, input) => {
    expect(() => buildRef(input)).toThrow(expect.objectContaining({ code: 'invalid_ref' }))
  })
})

describe('isCanonicalKind', () => {
  it('knows the kinds the contract reserves', () => {
    for (const kind of CANONICAL_KINDS) expect(isCanonicalKind(kind)).toBe(true)
    expect(isCanonicalKind('invoice')).toBe(false)
    expect(isCanonicalKind('Customer')).toBe(false)
  })
})
