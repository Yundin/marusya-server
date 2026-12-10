import z from 'zod'

import { getLogger } from './logger'

// Vendored из @v3rt3p/types#1.0.3: в 1.0.15 модуль `@v3rt3p/types/directives`
// удалён вместе с понятием device-директив в протоколе processor.
// Новые типы (будильники/таймеры/ночник/дисплей) — наши (capsule-stack).
export type Directive =
  | { all?: boolean, hour?: number, minute?: number; type: 'alarmDelete', }
  | { all?: boolean, index?: number; type: 'timerCancel', }
  | { data: unknown, type: 'customMarusya' }
  | { data: unknown, type: 'customQuasar' }
  | { day?: 'today' | 'tomorrow', hour?: number, minute?: number, type: 'alarmSet', weekdays?: number[] }
  | { level: number, type: 'soundSetLevel' }
  | { minutes?: number, name?: string, seconds?: number; type: 'timerSet', }
  | { type: 'bluetoothDisable' }
  | { type: 'bluetoothEnable' }
  | { type: 'displayOff' }
  | { type: 'displayOn' }
  | { type: 'listenAlwaysDisable' }
  | { type: 'listenAlwaysEnable' }
  | { type: 'nightLightDisable' }
  | { type: 'nightLightEnable' }
  | { type: 'soundLouder' }
  | { type: 'soundQuieter' }

// Вызов LLM функции-директивы из processor (types 1.0.15,
// `partialResponse.directives`); имена — из prepare.directiveFunctions.
export interface DirectiveFunctionCall {
  arguments: unknown
  name: string
}

// Зеркала JSON-схем из directive-functions.ts (§4.1 02-implement.md);
// невалидные аргументы LLM → null (директива отбрасывается).
const alarmSetArguments = z.strictObject({
  day: z.enum(['today', 'tomorrow']).optional(),
  // hour/minute опциональны: {} доходит до createAlarm и получает честный
  // «На какое время?» вместо молчаливого отброса с ложным «Ставлю будильник»
  hour: z.number().int().min(0).max(23).optional(),
  minute: z.number().int().min(0).max(59).optional(),
  weekdays: z.array(z.number().int().min(0).max(6)).optional()
})

const alarmDeleteArguments = z.strictObject({
  all: z.boolean().optional(),
  hour: z.number().int().min(0).max(23).optional(),
  minute: z.number().int().min(0).max(59).optional()
})

const timerSetArguments = z.strictObject({
  minutes: z.number().int().min(0).max(1439).optional(),
  name: z.string().max(200).optional(),
  seconds: z.number().int().min(0).max(59).optional()
})

const timerCancelArguments = z.strictObject({
  all: z.boolean().optional(),
  index: z.number().int().min(1).max(10).optional()
})

export function convertToMarusyaCommandDirective (directive: Directive): unknown {
  switch (directive.type) {
    case 'alarmDelete':
    case 'alarmSet':
    case 'displayOff':
    case 'displayOn':
    case 'listenAlwaysDisable':
    case 'listenAlwaysEnable':
    case 'nightLightDisable':
    case 'nightLightEnable':
    case 'soundLouder':
    case 'soundQuieter':
    case 'timerCancel':
    case 'timerSet': {
      // применяются в device-commands.ts (нужен конфиг девайса), не тут
      return null
    }
    case 'bluetoothDisable': {
      return {
        turn_on: false,
        type: 'bluetooth_pair'
      }
    }
    case 'bluetoothEnable': {
      return {
        turn_on: true,
        type: 'bluetooth_pair'
      }
    }
    case 'customMarusya': {
      return directive.data
    }
    case 'customQuasar': {
      throw new Error('Custom Quasar directives are not supported')
    }
    case 'soundSetLevel': {
      return {
        level: directive.level * 10,
        type: 'volume_control'
      }
    }
  }
}

// Конвертация вызова функции-директивы в device-директиву для vc-api.
// null — неизвестное имя или невалидные аргументы (директива отбрасывается).
export function directiveCallToDirective (call: DirectiveFunctionCall): Directive | null {
  const directive = directiveCallToDirectiveParsed(call)
  if (directive === null) {
    // Раньше молча: «Удалила все будильники» при отброшенной директиве
    // было неотличимо от успешной (инцидент 06–07.12.2026)
    getLogger().warn(`dropped invalid LLM directive call: ${call.name} args=${JSON.stringify(call.arguments)}`)
  }
  return directive
}

function directiveCallToDirectiveParsed (call: DirectiveFunctionCall): Directive | null {
  switch (call.name) {
    case 'alarmDelete': {
      const parsed = alarmDeleteArguments.safeParse(call.arguments)
      if (!parsed.success) {
        return null
      }
      // без all/hour+minute — не отбрасываем: disableAlarms сам выключит
      // единственный включённый или честно спросит/откажет
      return {
        type: 'alarmDelete',
        ...(parsed.data.all === undefined ? {} : { all: parsed.data.all }),
        ...(parsed.data.hour === undefined ? {} : { hour: parsed.data.hour }),
        ...(parsed.data.minute === undefined ? {} : { minute: parsed.data.minute })
      }
    }
    case 'bluetoothDisable':
    case 'bluetoothEnable':
    case 'displayOff':
    case 'displayOn':
    case 'listenAlwaysDisable':
    case 'listenAlwaysEnable':
    case 'nightLightDisable':
    case 'nightLightEnable':
    case 'soundLouder':
    case 'soundQuieter': {
      return { type: call.name }
    }
    case 'alarmSet': {
      const parsed = alarmSetArguments.safeParse(call.arguments)
      if (!parsed.success) {
        return null
      }
      return {
        type: 'alarmSet',
        ...(parsed.data.day === undefined ? {} : { day: parsed.data.day }),
        // «на семь» без минут — трактуем как :00; совсем без времени —
        // пропускаем, createAlarm ответит «На какое время?»
        ...(parsed.data.hour === undefined
          ? {}
          : { hour: parsed.data.hour, minute: parsed.data.minute ?? 0 }),
        ...(parsed.data.weekdays === undefined ? {} : { weekdays: parsed.data.weekdays })
      }
    }
    case 'soundSetLevel': {
      const arguments_ = call.arguments as null | undefined | { level?: unknown }
      if (typeof arguments_?.level !== 'number' || !Number.isFinite(arguments_.level)) {
        return null
      }
      // LLM может прислать level вне схемы (0..10); без клампа level*10 уйдёт
      // в masterVolume и сохранится в конфиг устройства как есть.
      return {
        level: Math.min(10, Math.max(0, Math.round(arguments_.level))),
        type: 'soundSetLevel'
      }
    }
    case 'timerCancel': {
      const parsed = timerCancelArguments.safeParse(call.arguments)
      if (!parsed.success) {
        return null
      }
      // без all/index — не отбрасываем: cancelTimers отменит единственный
      // таймер, спросит при нескольких или честно откажет
      return {
        type: 'timerCancel',
        ...(parsed.data.all === undefined ? {} : { all: parsed.data.all }),
        ...(parsed.data.index === undefined ? {} : { index: parsed.data.index })
      }
    }
    case 'timerSet': {
      const parsed = timerSetArguments.safeParse(call.arguments)
      if (!parsed.success) {
        return null
      }
      return {
        type: 'timerSet',
        ...(parsed.data.minutes === undefined ? {} : { minutes: parsed.data.minutes }),
        ...(parsed.data.name === undefined ? {} : { name: parsed.data.name }),
        ...(parsed.data.seconds === undefined ? {} : { seconds: parsed.data.seconds })
      }
    }
    default: {
      return null
    }
  }
}
