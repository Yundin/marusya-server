import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { isStopPhrase, matchVolumeDirective, normalizePhrase, stripWakeWord, volumeSpeech } from '../src/skills/phrases'

// то, что делает Dialog.processText перед матчингом
function toPhrase (text: string): string {
  return stripWakeWord(normalizePhrase(text))
}

describe('normalizePhrase + stripWakeWord', () => {
  it('снимает пунктуацию, регистр и ё', () => {
    assert.strictEqual(toPhrase('Маруся, Стоп!'), 'стоп')
    assert.strictEqual(toPhrase('МАРУСЯ, ЕЩЁ РАЗ'), 'еще раз')
    assert.strictEqual(toPhrase('громкость  на... пять'), 'громкость на пять')
  })

  it('срезает wake-слово только в начале', () => {
    assert.strictEqual(toPhrase('маруся маруся стоп'), 'маруся стоп')
    assert.strictEqual(toPhrase('стоп'), 'стоп')
  })
})

describe('isStopPhrase', () => {
  const yes = ['стоп', 'маруся стоп', 'Стоп!', 'stop', 'Маруся, stop.', 'хватит', 'замолчи', 'молчи', 'отмена', 'прервать']
  const no = ['стоп-кадр', 'хватит шутить', 'останови таймер', 'тихо', '', 'маруся']

  for (const text of yes) {
    it(`матчит: ${text}`, () => {
      assert.ok(isStopPhrase(toPhrase(text)))
    })
  }
  for (const text of no) {
    it(`не матчит: ${text || '(пусто)'}`, () => {
      assert.ok(!isStopPhrase(toPhrase(text)))
    })
  }
})

describe('matchVolumeDirective', () => {
  it('громче/тише → шаг', () => {
    assert.deepStrictEqual(matchVolumeDirective(toPhrase('маруся громче')), { type: 'soundLouder' })
    assert.deepStrictEqual(matchVolumeDirective(toPhrase('маруся тише')), { type: 'soundQuieter' })
    assert.deepStrictEqual(matchVolumeDirective(toPhrase('сделай погромче')), { type: 'soundLouder' })
    assert.deepStrictEqual(matchVolumeDirective(toPhrase('потише')), { type: 'soundQuieter' })
    assert.deepStrictEqual(matchVolumeDirective(toPhrase('громкость выше')), { type: 'soundLouder' })
    assert.deepStrictEqual(matchVolumeDirective(toPhrase('громкость меньше')), { type: 'soundQuieter' })
  })

  it('уровень словами и цифрами', () => {
    assert.deepStrictEqual(matchVolumeDirective(toPhrase('маруся громкость на пять')), { type: 'soundSetLevel', level: 5 })
    assert.deepStrictEqual(matchVolumeDirective(toPhrase('громкость ноль')), { type: 'soundSetLevel', level: 0 })
    assert.deepStrictEqual(matchVolumeDirective(toPhrase('поставь громкость десять')), { type: 'soundSetLevel', level: 10 })
    assert.deepStrictEqual(matchVolumeDirective(toPhrase('громкость на 7')), { type: 'soundSetLevel', level: 7 })
    assert.deepStrictEqual(matchVolumeDirective(toPhrase('установи громкость на 1')), { type: 'soundSetLevel', level: 1 })
  })

  it('максимум и выключение звука', () => {
    assert.deepStrictEqual(matchVolumeDirective(toPhrase('максимальная громкость')), { type: 'soundSetLevel', level: 10 })
    assert.deepStrictEqual(matchVolumeDirective(toPhrase('громкость на максимум')), { type: 'soundSetLevel', level: 10 })
    assert.deepStrictEqual(matchVolumeDirective(toPhrase('выключи звук')), { type: 'soundSetLevel', level: 0 })
  })

  it('вне диапазона или без уровня — в LLM', () => {
    assert.strictEqual(matchVolumeDirective(toPhrase('громкость 50')), null)
    assert.strictEqual(matchVolumeDirective(toPhrase('громкость на двадцать')), null)
    assert.strictEqual(matchVolumeDirective(toPhrase('громкость')), null)
    assert.strictEqual(matchVolumeDirective(toPhrase('какая громкость')), null)
    assert.strictEqual(matchVolumeDirective(toPhrase('поставь будильник на пять')), null)
  })
})

describe('volumeSpeech', () => {
  it('шкала 0-10, округление промежуточных', () => {
    assert.strictEqual(volumeSpeech(50), 'Громкость 5')
    assert.strictEqual(volumeSpeech(0), 'Громкость 0')
    assert.strictEqual(volumeSpeech(100), 'Громкость 10')
    assert.strictEqual(volumeSpeech(45), 'Громкость 5') // колонка PUT-ом записала 45
    assert.strictEqual(volumeSpeech(7), 'Громкость 1')
  })
})
