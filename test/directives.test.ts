import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { directiveCallToDirective } from '../src/directives'

describe('directiveCallToDirective', () => {
  it('alarmSet: валидные аргументы проходят, день опционален', () => {
    const directive = directiveCallToDirective({ arguments: { hour: 7, minute: 30 }, name: 'alarmSet' })
    assert.ok(directive)
    assert.strictEqual(directive.type, 'alarmSet')

    const withDay = directiveCallToDirective({
      arguments: { day: 'tomorrow', hour: 7, minute: 30, weekdays: [0, 6] },
      name: 'alarmSet'
    })
    assert.ok(withDay)
    assert.strictEqual(withDay.type, 'alarmSet')
    assert.deepEqual(withDay.weekdays, [0, 6])
  })

  it('alarmSet: час без минут — трактуется как :00; мусор/границы — null', () => {
    // «на семь» без минут — валидация подставляет minute 0
    const hourOnly = directiveCallToDirective({ arguments: { hour: 7 }, name: 'alarmSet' })
    assert.ok(hourOnly)
    assert.strictEqual(hourOnly.type, 'alarmSet')
    assert.strictEqual((hourOnly as { minute: number }).minute, 0)

    // совсем без времени — директива проходит, createAlarm честно спросит
    const noTime = directiveCallToDirective({ arguments: {}, name: 'alarmSet' })
    assert.ok(noTime)
    assert.strictEqual(noTime.type, 'alarmSet')

    assert.strictEqual(directiveCallToDirective({ arguments: null, name: 'alarmSet' }), null)
    assert.strictEqual(
      directiveCallToDirective({ arguments: { hour: 7, junk: 1, minute: 30 }, name: 'alarmSet' }),
      null)
    assert.strictEqual(
      directiveCallToDirective({ arguments: { hour: 25, minute: 0 }, name: 'alarmSet' }),
      null)
    assert.strictEqual(
      directiveCallToDirective({ arguments: { hour: 7, minute: 30, weekdays: [7] }, name: 'alarmSet' }),
      null)
  })

  it('alarmDelete без цели проходит — честный фолбэк в disableAlarms', () => {
    // {} при одном включённом выключает его, при нескольких — вопрос, при нуле — отказ
    const empty = directiveCallToDirective({ arguments: {}, name: 'alarmDelete' })
    assert.ok(empty)
    assert.strictEqual(empty.type, 'alarmDelete')
    const hourOnly = directiveCallToDirective({ arguments: { hour: 7 }, name: 'alarmDelete' })
    assert.ok(hourOnly)
    assert.strictEqual(hourOnly.type, 'alarmDelete')
    const ok = directiveCallToDirective({ arguments: { all: true }, name: 'alarmDelete' })
    assert.ok(ok)
    const byTime = directiveCallToDirective({ arguments: { hour: 7, minute: 30 }, name: 'alarmDelete' })
    assert.ok(byTime)
  })

  it('timerSet/timerCancel: валидация границ', () => {
    assert.strictEqual(
      directiveCallToDirective({ arguments: { minutes: 2000 }, name: 'timerSet' }),
      null)
    assert.strictEqual(
      directiveCallToDirective({ arguments: { seconds: 60 }, name: 'timerSet' }),
      null)
    const timer = directiveCallToDirective({ arguments: { minutes: 90, name: 'чай' }, name: 'timerSet' })
    assert.ok(timer)

    // без all/index — не отбрасываем: cancelTimers отменит единственный,
    // спросит при нескольких или честно откажет
    const cancelEmpty = directiveCallToDirective({ arguments: {}, name: 'timerCancel' })
    assert.ok(cancelEmpty)
    assert.strictEqual(
      directiveCallToDirective({ arguments: { index: 11 }, name: 'timerCancel' }),
      null)
    const cancelAll = directiveCallToDirective({ arguments: { all: true }, name: 'timerCancel' })
    assert.ok(cancelAll)
    const cancelByIndex = directiveCallToDirective({ arguments: { index: 2 }, name: 'timerCancel' })
    assert.ok(cancelByIndex)
  })

  it('функции без аргументов: bluetooth/ночник/дисплей', () => {
    for (const name of ['bluetoothDisable', 'bluetoothEnable', 'displayOff',
      'displayOn', 'nightLightDisable', 'nightLightEnable', 'soundLouder', 'soundQuieter']) {
      const directive = directiveCallToDirective({ arguments: {}, name })
      assert.ok(directive, name)
    }
  })

  it('неизвестное имя и битый soundSetLevel — null', () => {
    assert.strictEqual(directiveCallToDirective({ arguments: {}, name: 'enableAlarm' }), null)
    assert.strictEqual(directiveCallToDirective({ arguments: {}, name: 'soundSetLevel' }), null)
    const clamped = directiveCallToDirective({ arguments: { level: 42 }, name: 'soundSetLevel' })
    assert.ok(clamped)
    assert.strictEqual(clamped.type, 'soundSetLevel')
    assert.strictEqual(clamped.level, 10)
  })
})
