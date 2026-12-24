// semver 没有随包类型（未装 @types/semver）；这里只声明本仓库用到的面。
declare module 'semver' {
  export function valid(version: string): string | null
  export function satisfies(version: string, range: string): boolean
  export function lte(a: string, b: string): boolean
  export function gte(a: string, b: string): boolean
  export function gt(a: string, b: string): boolean
  export function lt(a: string, b: string): boolean
  export function eq(a: string, b: string): boolean
}
