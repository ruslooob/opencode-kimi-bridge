import { expect, test } from "bun:test"
import { parseUsagePayload } from "../src/usage.ts"

test("parseUsagePayload maps the current Kimi usages response", () => {
  const rows = parseUsagePayload({
    goods_version: 2,
    usages: {
      limit_5h: { used_ratio: 0.3, reset_time: "2026-09-11T18:00:00Z" },
      limit_7d: { used_ratio: 0.2, reset_time: "2026-09-17T00:00:00Z" },
      limit_month_total: { used_ratio: 0.4, reset_time: "2026-10-01T00:00:00Z" },
      limit_month_code: { used_ratio: 0.25, reset_time: "2026-10-01T00:00:00Z" },
    },
  })

  expect(rows).toEqual([
    { label: "5h limit", used: 0.3, limit: 1, resetHint: "reset now" },
    { label: "Weekly limit", used: 0.2, limit: 1, resetHint: "reset now" },
    { label: "Monthly limit", used: 0.4, limit: 1, resetHint: "reset now" },
  ])
})

test("parseUsagePayload ignores malformed current quota entries and clamps ratios", () => {
  const rows = parseUsagePayload({
    usages: {
      limit_5h: "half",
      limit_7d: { reset_time: "2026-09-17T00:00:00Z" },
      limit_month_total: { used_ratio: "1.4" },
      limit_month_code: { used_ratio: -0.2 },
    },
  })

  expect(rows).toEqual([{ label: "Monthly limit", used: 1, limit: 1, resetHint: undefined }])
})

test("parseUsagePayload maps summary and rolling limits", () => {
  const rows = parseUsagePayload({
    usage: {
      limit: "100",
      used: "1",
      remaining: "99",
      reset_in: 6 * 86_400 + 13 * 3_600 + 52 * 60,
    },
    limits: [
      {
        window: {
          duration: 300,
          timeUnit: "TIME_UNIT_MINUTE",
        },
        detail: {
          limit: "100",
          remaining: "100",
          reset_in: 3 * 3_600 + 52 * 60,
        },
      },
    ],
  })

  expect(rows).toEqual([
    {
      label: "Weekly limit",
      used: 1,
      limit: 100,
      resetHint: "resets in 6d 13h 52m",
    },
    {
      label: "5h limit",
      used: 0,
      limit: 100,
      resetHint: "resets in 3h 52m",
    },
  ])
})

test("parseUsagePayload preserves immediate reset hints", () => {
  const rows = parseUsagePayload({
    usage: {
      limit: 100,
      used: 100,
      reset_in: 0,
    },
  })

  expect(rows[0]?.resetHint).toBe("reset now")
})
