// Fengari exposes the untyped Lua C API. Keep it behind the typed LuaAdapter boundary.
declare module "fengari" {
  export const lua: any;
  export const lauxlib: any;
  export const lualib: any;
  export function to_luastring(value: string): Uint8Array;
}
declare module "*.lua" {
  const source: string;
  export default source;
}
