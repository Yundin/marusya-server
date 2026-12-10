/**
 * Функции-директивы, доступные LLM через processor (передаются в prepare).
 * Имена обязаны совпадать с типами Directive, которые device-commands.ts умеет
 * применять к конфигу/командам колонки, а directives.ts — валидировать.
 * Схемы — из specs/full-feature-set/02-implement.md §4.1 с поправкой DECISIONS.md:
 * без alarmEnable (D9 — «включи будильник» = alarmSet). «Отложи» — это alarmSet
 * на now + X минут, отдельной функции больше нет.
 */
export interface DirectiveFunctionInfo {
  arguments: unknown
  description: string
}

export type DirectiveFunctions = Record<string, DirectiveFunctionInfo>

export const MARUSYA_DIRECTIVE_FUNCTIONS: DirectiveFunctions = {
  alarmDelete: {
    arguments: {
      additionalProperties: false,
      properties: {
        all: { description: 'true — удалить все будильники', type: 'boolean' },
        hour: { description: 'Час удаляемого будильника', maximum: 23, minimum: 0, type: 'integer' },
        minute: { description: 'Минута удаляемого будильника', maximum: 59, minimum: 0, type: 'integer' }
      },
      type: 'object'
    },
    description: 'Удалить (выключить) будильник на указанное время или все будильники.'
  },
  alarmSet: {
    arguments: {
      additionalProperties: false,
      properties: {
        day: { description: 'Только если пользователь явно сказал «сегодня» или «завтра»', enum: ['today', 'tomorrow'], type: 'string' },
        hour: { description: 'Час, 0–23', maximum: 23, minimum: 0, type: 'integer' },
        minute: { description: 'Минута, 0–59', maximum: 59, minimum: 0, type: 'integer' },
        weekdays: { description: 'Дни повтора, 0=воскресенье … 6=суббота. Опустить для разового будильника. ежедневно=[0,1,2,3,4,5,6], по будням=[1,2,3,4,5], по выходным=[0,6]', items: { maximum: 6, minimum: 0, type: 'integer' }, type: 'array', uniqueItems: true }
      },
      required: ['hour', 'minute'],
      type: 'object'
    },
    description: 'Поставить будильник. Разовый ставится на ближайшее будущее наступление. «Включи будильник на X» — тоже alarmSet.'
  },
  bluetoothDisable: {
    arguments: {
      additionalProperties: false,
      properties: {},
      type: 'object'
    },
    description: 'Выключить Bluetooth-сопряжение колонки'
  },
  bluetoothEnable: {
    arguments: {
      additionalProperties: false,
      properties: {},
      type: 'object'
    },
    description: 'Включить режим Bluetooth-сопряжения колонки (найти с телефона)'
  },
  displayOff: {
    arguments: {
      additionalProperties: false,
      properties: {},
      type: 'object'
    },
    description: 'Выключить дисплей колонки («выключи дисплей/экран/часы»)'
  },
  displayOn: {
    arguments: {
      additionalProperties: false,
      properties: {},
      type: 'object'
    },
    description: 'Включить часы на дисплее колонки («включи/покажи часы»)'
  },
  listenAlwaysDisable: {
    arguments: {
      additionalProperties: false,
      properties: {},
      type: 'object'
    },
    description: 'Выключить режим постоянного слушания: после ответов колонка снова будет ждать wake-слово «Маруся»'
  },
  listenAlwaysEnable: {
    arguments: {
      additionalProperties: false,
      properties: {},
      type: 'object'
    },
    description: 'Включить режим постоянного слушания после ответов колонки: микрофон остаётся открытым, wake-слово не нужно; выключается фразой «стоп» или тишиной'
  },
  nightLightDisable: {
    arguments: {
      additionalProperties: false,
      properties: {},
      type: 'object'
    },
    description: 'Выключить ночник колонки'
  },
  nightLightEnable: {
    arguments: {
      additionalProperties: false,
      properties: {},
      type: 'object'
    },
    description: 'Включить ночник колонки'
  },
  soundLouder: {
    arguments: {
      additionalProperties: false,
      properties: {},
      type: 'object'
    },
    description: 'Сделать колонку громче на один шаг (примерно 10%)'
  },
  soundQuieter: {
    arguments: {
      additionalProperties: false,
      properties: {},
      type: 'object'
    },
    description: 'Сделать колонку тише на один шаг (примерно 10%)'
  },
  soundSetLevel: {
    arguments: {
      additionalProperties: false,
      properties: {
        level: {
          description: 'Желаемый уровень громкости от 0 до 10',
          maximum: 10,
          minimum: 0,
          type: 'integer'
        }
      },
      required: ['level'],
      type: 'object'
    },
    description: 'Установить громкость колонки (0-10)'
  },
  timerCancel: {
    arguments: {
      additionalProperties: false,
      properties: {
        all: { description: 'true — отменить все таймеры', type: 'boolean' },
        index: { description: 'Номер таймера из state-записи timers', maximum: 10, minimum: 1, type: 'integer' }
      },
      type: 'object'
    },
    description: 'Отменить таймер: all — все, иначе index — номер из записи timers в state.'
  },
  timerSet: {
    arguments: {
      additionalProperties: false,
      properties: {
        minutes: { description: 'Сколько минут (0–1439)', maximum: 1439, minimum: 0, type: 'integer' },
        name: { description: 'Имя таймера, если пользователь его назвал («на чай» → чай)', type: 'string' },
        seconds: { description: 'Сколько секунд (0–59)', maximum: 59, minimum: 0, type: 'integer' }
      },
      type: 'object'
    },
    description: 'Поставить таймер. «Полтора часа» → minutes 90, «час двадцать» → 80.'
  }
}
