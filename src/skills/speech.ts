// Фолбэк-фразы: сервер подменяет текст LLM ТОЛЬКО когда применение
// функции провалилось (не нашла / вне диапазона / лимит / время прошло).
// Женский род, коротко (specs/full-feature-set/02-implement.md §3.5).

export const FALLBACK = {
  alarmLimit: (): string => 'Слишком много будильников, для начала удалите лишние.',
  alarmNotFound: (hhmm: string): string => `Не нашла будильник на ${hhmm}.`,
  alarmTimeMissing: (): string => 'Не поняла, на какое время поставить будильник.',
  alarmTimePassed: (hhmm: string): string => `${hhmm} сегодня уже прошло.`,
  noAlarms: (): string => 'Включённых будильников нет.',
  noRingingAlarm: (): string => 'Сейчас ничего не звонит.',
  noTimers: (): string => 'Активных таймеров нет.',
  storageUnavailable: (): string => 'Сейчас не могу изменить настройки колонки.',
  timerDuration: (): string => 'Не поняла, на какое время поставить таймер.',
  timerFired: (name: string): string => name ? `Таймер «${name}» сработал` : '',
  timerLimit: (): string => 'Слишком много таймеров, для начала отмените лишние.',
  timerNotFound: (list: string): string => `Такой таймер не нашла. ${list}`,
  whichAlarm: (list: string): string => `Какой будильник выключить? ${list}`,
  whichTimer: (list: string): string => `Какой таймер отменить? ${list}`
}
