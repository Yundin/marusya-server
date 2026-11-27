import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { bearerTokenMatches } from '../src/vc-api'

describe('bearerTokenMatches', () => {
  const secret = 's3cret-token-value'

  it('валидный Bearer-токен проходит', () => {
    assert.strictEqual(bearerTokenMatches(`Bearer ${secret}`, secret), true)
  })

  it('неверный токен отклоняется', () => {
    assert.strictEqual(bearerTokenMatches('Bearer wrong-token', secret), false)
    assert.strictEqual(bearerTokenMatches(`Bearer ${secret}x`, secret), false)
    assert.strictEqual(bearerTokenMatches(`Bearer ${secret.slice(0, -1)}`, secret), false)
  })

  it('без заголовка или без секрета — отклоняется', () => {
    assert.strictEqual(bearerTokenMatches(undefined, secret), false)
    assert.strictEqual(bearerTokenMatches(`Bearer ${secret}`, undefined), false)
    assert.strictEqual(bearerTokenMatches(`Bearer ${secret}`, ''), false)
    assert.strictEqual(bearerTokenMatches('', secret), false)
  })

  it('не-Bearer схема отклоняется', () => {
    assert.strictEqual(bearerTokenMatches(`bearer ${secret}`, secret), false)
    assert.strictEqual(bearerTokenMatches(`Basic ${secret}`, secret), false)
    assert.strictEqual(bearerTokenMatches(secret, secret), false)
  })
})
