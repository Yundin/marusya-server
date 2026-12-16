import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { directiveCallToDirective } from '../src/directives'

describe('directiveCallToDirective', () => {
  it('функции без аргументов проходят', () => {
    for (const name of ['bluetoothDisable', 'bluetoothEnable', 'soundLouder', 'soundQuieter']) {
      const directive = directiveCallToDirective({ arguments: {}, name })
      assert.ok(directive, name)
      assert.strictEqual(directive!.type, name)
    }
  })

  it('soundSetLevel: валидный level проходит, границы клампятся в 0..10', () => {
    const ok = directiveCallToDirective({ arguments: { level: 5 }, name: 'soundSetLevel' })
    assert.ok(ok)
    assert.strictEqual((ok as { level: number }).level, 5)

    const clamped = directiveCallToDirective({ arguments: { level: 42 }, name: 'soundSetLevel' })
    assert.ok(clamped)
    assert.strictEqual((clamped as { level: number }).level, 10)

    const floor = directiveCallToDirective({ arguments: { level: -3 }, name: 'soundSetLevel' })
    assert.ok(floor)
    assert.strictEqual((floor as { level: number }).level, 0)

    const fractional = directiveCallToDirective({ arguments: { level: 3.6 }, name: 'soundSetLevel' })
    assert.ok(fractional)
    assert.strictEqual((fractional as { level: number }).level, 4)
  })

  it('мусорные аргументы и неизвестное имя — null (директива отбрасывается)', () => {
    assert.strictEqual(directiveCallToDirective({ arguments: null, name: 'soundSetLevel' }), null)
    assert.strictEqual(
      directiveCallToDirective({ arguments: { level: 'громче' }, name: 'soundSetLevel' }),
      null)
    const tolerant = directiveCallToDirective({ arguments: { junk: 1 }, name: 'bluetoothEnable' })
    assert.ok(tolerant)
    assert.strictEqual(
      directiveCallToDirective({ arguments: {}, name: 'enableAlarm' }),
      null)
    assert.strictEqual(
      directiveCallToDirective({ arguments: undefined, name: 'soundSetLevel' }),
      null)
  })
})
