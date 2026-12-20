import { test, expect } from "bun:test"
import fs from "node:fs"
import * as mod from "../src/index.ts"

// The default definition exposes both the v2 setup and the v1 server
// compatibility entrypoint, with no named exports.
test("src/index.ts exports exactly one default dual-version PluginModule object", () => {
  const keys = Object.keys(mod)
  expect(keys).toEqual(["default"])
  const plugin = (mod as { default: unknown }).default
  expect(typeof plugin).toBe("object")
  expect(plugin).not.toBeNull()
  const obj = plugin as Record<string, unknown>
  expect(typeof obj.server).toBe("function")
  expect(typeof obj.setup).toBe("function")
  expect("id" in obj).toBe(true)
})

test("package exposes a separate TUI entrypoint", () => {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    exports?: Record<string, string>
  }
  expect(pkg.exports?.["./tui"]).toBe("./src/tui.tsx")
  expect(fs.existsSync(new URL("../src/tui.tsx", import.meta.url))).toBe(true)
})
