import { lua, lauxlib, lualib, to_luastring as ls } from "fengari";

/** Pure data bridge: no JavaScript objects, filesystem, environment, or network in Lua. */
export class LuaAdapter {
  private state = lauxlib.luaL_newstate();
  private module = 0;
  private budget = 1000;
  private arrays = new WeakSet<object>();
  private readonly jsonNull = {};

  constructor(source: string) {
    try {
      for (const [name, open] of [
        ["_G", lualib.luaopen_base], ["table", lualib.luaopen_table],
        ["string", lualib.luaopen_string], ["math", lualib.luaopen_math], ["utf8", lualib.luaopen_utf8],
      ] as const) {
        lauxlib.luaL_requiref(this.state, ls(name), open, 1);
        lua.lua_pop(this.state, 1);
      }
      for (const name of ["dofile", "loadfile", "load", "print", "collectgarbage", "pcall", "xpcall"]) {
        lua.lua_pushnil(this.state);
        lua.lua_setglobal(this.state, ls(name));
      }
      lua.lua_pushlightuserdata(this.state, this.jsonNull);
      lua.lua_setglobal(this.state, ls("json_null"));
      lua.lua_sethook(this.state, () => {
        if (--this.budget <= 0) lauxlib.luaL_error(this.state, ls("Lua instruction budget exceeded"));
      }, lua.LUA_MASKCOUNT, 1000);
      lua.lua_pushjsfunction(this.state, () => {
        try { this.push(JSON.parse(lua.lua_tojsstring(this.state, 1))); }
        catch { return lauxlib.luaL_error(this.state, ls("invalid JSON")); }
        return 1;
      });
      lua.lua_setglobal(this.state, ls("json_decode"));
      lua.lua_pushjsfunction(this.state, () => {
        try { lua.lua_pushstring(this.state, ls(JSON.stringify(this.read(1)))); }
        catch { return lauxlib.luaL_error(this.state, ls("invalid JSON value")); }
        return 1;
      });
      lua.lua_setglobal(this.state, ls("json_encode"));
      if (lauxlib.luaL_loadbufferx(this.state, ls(source), null, ls("provider_adapter"), ls("t")) !== lua.LUA_OK
        || lua.lua_pcall(this.state, 0, 1, 0) !== lua.LUA_OK) throw new Error("invalid Lua adapter");
      if (!lua.lua_istable(this.state, -1)) throw new Error("adapter must return a table");
      lua.lua_getfield(this.state, -1, ls("api_version"));
      if (lua.lua_tonumber(this.state, -1) !== 1) throw new Error("unsupported adapter api_version");
      lua.lua_pop(this.state, 1);
      for (const name of ["build_request", "parse_response", "parse_event"]) {
        lua.lua_getfield(this.state, -1, ls(name));
        if (!lua.lua_isfunction(this.state, -1)) throw new Error(`missing adapter function: ${name}`);
        lua.lua_pop(this.state, 1);
      }
      this.module = lauxlib.luaL_ref(this.state, lua.LUA_REGISTRYINDEX);
    } catch (error) { this.close(); throw error; }
  }

  call<T>(name: string, ...args: unknown[]): T {
    this.budget = 1000;
    lua.lua_settop(this.state, 0);
    try {
      lua.lua_rawgeti(this.state, lua.LUA_REGISTRYINDEX, this.module);
      lua.lua_getfield(this.state, -1, ls(name));
      for (const arg of args) this.push(arg);
      if (lua.lua_pcall(this.state, args.length, 1, 0) !== lua.LUA_OK) throw new Error("Lua adapter execution failed");
      return this.read(-1) as T;
    } finally { lua.lua_settop(this.state, 0); }
  }

  close(): void { if (this.state) { lua.lua_close(this.state); this.state = null; } }

  private push(value: unknown, depth = 0): void {
    if (depth > 48) throw new Error("adapter input nesting limit exceeded");
    if (value == null) lua.lua_pushlightuserdata(this.state, this.jsonNull);
    else if (typeof value === "string") lua.lua_pushstring(this.state, ls(value));
    else if (typeof value === "number") lua.lua_pushnumber(this.state, value);
    else if (typeof value === "boolean") lua.lua_pushboolean(this.state, value);
    else if (typeof value === "object") {
      lua.lua_newtable(this.state);
      if (Array.isArray(value)) {
        this.arrays.add(lua.lua_topointer(this.state, -1));
        value.forEach((item, index) => { this.push(item, depth + 1); lua.lua_rawseti(this.state, -2, index + 1); });
      } else {
        for (const [key, item] of Object.entries(value)) {
          if (item === undefined) continue;
          this.push(item, depth + 1); lua.lua_setfield(this.state, -2, ls(key));
        }
      }
    } else throw new Error("unsupported adapter input");
  }

  private read(index: number, depth = 0, seen = new Set<object>()): unknown {
    if (depth > 48) throw new Error("adapter output nesting limit exceeded");
    index = lua.lua_absindex(this.state, index);
    switch (lua.lua_type(this.state, index)) {
      case lua.LUA_TNIL: return null;
      case lua.LUA_TLIGHTUSERDATA:
        if (lua.lua_touserdata(this.state, index) === this.jsonNull) return null;
        throw new Error("unsupported adapter userdata");
      case lua.LUA_TBOOLEAN: return lua.lua_toboolean(this.state, index);
      case lua.LUA_TNUMBER: return lua.lua_tonumber(this.state, index);
      case lua.LUA_TSTRING: return lua.lua_tojsstring(this.state, index);
      case lua.LUA_TTABLE: {
        const pointer = lua.lua_topointer(this.state, index);
        if (seen.has(pointer)) throw new Error("cyclic adapter output");
        seen.add(pointer);
        const entries: Array<[string | number, unknown]> = [];
        lua.lua_pushnil(this.state);
        while (lua.lua_next(this.state, index)) {
          if (entries.length > 100_000) throw new Error("adapter output size limit exceeded");
          const key = lua.lua_type(this.state, -2) === lua.LUA_TNUMBER
            ? lua.lua_tonumber(this.state, -2) : lua.lua_tojsstring(this.state, -2);
          if (typeof key !== "number" && typeof key !== "string") throw new Error("invalid table key");
          entries.push([key, this.read(-1, depth + 1, seen)]);
          lua.lua_pop(this.state, 1);
        }
        seen.delete(pointer);
        if (this.arrays.has(pointer) || (entries.length > 0 && entries.every(([key]) => typeof key === "number"))) {
          entries.sort((a, b) => Number(a[0]) - Number(b[0]));
          if (entries.some(([key], i) => key !== i + 1)) throw new Error("sparse Lua array");
          return entries.map(([, value]) => value);
        }
        return Object.fromEntries(entries);
      }
      default: throw new Error("adapter output must contain only JSON data");
    }
  }
}
