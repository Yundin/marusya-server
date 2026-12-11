import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { findStopPhrase, isStopPhrase, matchVolumeDirective, normalizePhrase, splitByWakeWord, stripWakeWord, volumeSpeech } from '../src/skills/phrases'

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

  it('голый wake одним словом — пустой текст (specs/always-listen D5)', () => {
    assert.strictEqual(toPhrase('Маруся'), '')
    assert.strictEqual(toPhrase('Маруся?'), '')
    assert.strictEqual(toPhrase('МАРУСЯ.'), '')
    assert.strictEqual(toPhrase('маруся привет'), 'привет')
  })

  it('слышимые вариации wake-слова стрипаются и режутся как «маруся»', () => {
    assert.strictEqual(toPhrase('Марюся, стоп.'), 'стоп')
    assert.strictEqual(toPhrase('Варуся?'), '')
    assert.strictEqual(toPhrase('Марусь, который час'), 'который час')
    assert.deepStrictEqual(
      splitByWakeWord(normalizePhrase('ой, варюся, стоп')),
      ['ой', 'стоп']
    )
    // продолжения слова не задеваются
    assert.strictEqual(toPhrase('маруська сидела'), 'маруська сидела')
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

describe('splitByWakeWord', () => {
  it('режет по «маруся» в любом месте', () => {
    assert.deepStrictEqual(splitByWakeWord(normalizePhrase('ой, Маруся, стоп')), ['ой', 'стоп'])
    assert.deepStrictEqual(
      splitByWakeWord(normalizePhrase('Маруся, расскажи историю, а, нет, ладно, Маруся, stop')),
      ['расскажи историю а нет ладно', 'stop']
    )
  })

  it('без wake-слова — вся строка одним сегментом', () => {
    assert.deepStrictEqual(splitByWakeWord(normalizePhrase('стоп')), ['стоп'])
    assert.deepStrictEqual(splitByWakeWord(normalizePhrase('хватит шутить')), ['хватит шутить'])
  })

  it('«маруся» внутри слова не режет («про марусю»)', () => {
    assert.deepStrictEqual(splitByWakeWord(normalizePhrase('расскажи про марусю')), ['расскажи про марусю'])
  })
})

describe('findStopPhrase (стоп в любой части текста)', () => {
  const yes = [
    'Маруся, стоп',
    'Маруся, stop.',
    'стоп',
    'ой, Маруся, стоп',
    'мимо, Маруся, хватит',
    'Маруся, расскажи историю, а, нет, ладно, Маруся, stop',
    'Маруся, включи ночник, а, нет, Маруся, стоп'
  ]
  const no = [
    // стоп внутри сегмента без wake-слова — не перехват, уходит в LLM
    'стоп-кадр',
    'хватит шутить',
    'ой, стоп',
    'Маруся, расскажи историю',
    // стоп в конце без повторного wake-слова — не перехват, как «ой, стоп»
    'Маруся, включи ночник, нет, стоп',
    'расскажи про Марусю',
    'Маруся, поставь таймер на стоп часов',
    ''
  ]

  for (const text of yes) {
    it(`останавливает: ${text}`, () => {
      assert.ok(findStopPhrase(normalizePhrase(text)) !== null)
    })
  }
  for (const text of no) {
    it(`пропускает в LLM: ${text || '(пусто)'}`, () => {
      assert.strictEqual(findStopPhrase(normalizePhrase(text)), null)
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
