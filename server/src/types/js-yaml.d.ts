// js-yaml 没有随包类型（未装 @types/js-yaml）；这里只声明本仓库用到的面。
declare module 'js-yaml' {
  export class Type {
    constructor(...args: any[])
  }
  export const DEFAULT_SCHEMA: any
  export const FAILSAFE_SCHEMA: any
  export function load(...args: any[]): any
  export function dump(...args: any[]): string
}
