export type Directive =
  | { data: unknown, type: 'customMarusya' }
  | { data: unknown, type: 'customQuasar' }
  | { level: number, type: 'soundSetLevel' }
  | { type: 'bluetoothDisable' }
  | { type: 'bluetoothEnable' }
  | { type: 'soundLouder' }
  | { type: 'soundQuieter' }

export interface DirectiveFunctionCall {
  arguments: unknown
  name: string
}

export function convertToMarusyaCommandDirective (directive: Directive): unknown {
  switch (directive.type) {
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
    case 'soundLouder': {
      return null
    }
    case 'soundQuieter': {
      return null
    }
    case 'soundSetLevel': {
      return {
        level: directive.level * 10,
        type: 'volume_control'
      }
    }
  }
}

export function directiveCallToDirective (call: DirectiveFunctionCall): Directive | null {
  switch (call.name) {
    case 'bluetoothDisable':
    case 'bluetoothEnable':
    case 'soundLouder':
    case 'soundQuieter': {
      return { type: call.name }
    }
    case 'soundSetLevel': {
      const arguments_ = call.arguments as null | undefined | { level?: unknown }
      if (typeof arguments_?.level !== 'number' || !Number.isFinite(arguments_.level)) {
        return null
      }
      return {
        level: Math.min(10, Math.max(0, Math.round(arguments_.level))),
        type: 'soundSetLevel'
      }
    }
    default: {
      return null
    }
  }
}
