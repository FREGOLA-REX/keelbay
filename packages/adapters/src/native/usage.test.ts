import { it, expect } from "vitest";
import { antigravityUsage, codexUsage } from "./usage.js";

const now = Date.parse("2026-12-16T00:00:00Z");
const primary = { windowDurationMins: 300, usedPercent: 64, resetsAt: now / 1000 + 9000 };
const secondary = { windowDurationMins: 10080, usedPercent: 100, resetsAt: now / 1000 + 70000 };
const codex = (first = primary, limitId = "codex") => codexUsage({
  accountId: "private", rateLimits: { limitId, primary: first, secondary, credits: { balance: "private" } },
  rateLimitsByLimitId: { other: { primary: secondary } },
}, now);
const bucket = { id: "gemini-weekly", name: "private", window: "weekly", remaining_fraction: 0.125,
  reset_time: "2026-12-17T00:00:00Z" };
const usage = {
  status: "SUCCESS", num_turns: 0, response: "private", conversation_id: "private",
  command: { name: "usage", data: { groups: [{ name: "private", buckets: [bucket] }] } },
};
const agy = (...buckets: unknown[]) => antigravityUsage({
  ...usage, command: { ...usage.command, data: { groups: [{ buckets }] } },
}, now);

it("projects only current Codex windows and the known Gemini pool, preserving zero and partial usage", () => {
  expect(codex()).toStrictEqual({ pool: "Codex", checkedAt: now, windows: [
    { minutes: 300, remainingPercent: 36, resetsAt: primary.resetsAt * 1000 },
    { minutes: 10080, remainingPercent: 0, resetsAt: secondary.resetsAt * 1000 },
  ] });
  expect(agy({ id: "unknown" }, bucket)).toStrictEqual({ checkedAt: now, pool: "Gemini", windows: [
    { minutes: 10080, remainingPercent: 12.5, resetsAt: now + 86400000 },
  ] });
});

it("cannot turn unsupported, stale or ambiguous fields, prior replies or malformed values into quota", () => {
  for (const output of [
    codex(primary, "other"), codex({ ...primary, usedPercent: 110 }), codex({ ...primary, usedPercent: NaN }),
    codex({ ...primary, resetsAt: now / 1000 }), codex({ ...primary, resetsAt: now }),
    codex({ ...primary, windowDurationMins: 0 }), codexUsage({ response: "Limit reached" }, now),
    agy(), agy(bucket, bucket), agy({ ...bucket, reset_time: "2026-12-16T24:00:00Z" }), agy({ ...bucket, reset_time: "2026-12-10T01:00:00Z" }),
    agy({ ...bucket, remaining_fraction: "1" }), agy({ ...bucket, remaining_fraction: 10 }),
    agy({ ...bucket, id: "unrecognized" }), agy({ ...bucket, window: "monthly" }),
    antigravityUsage({ ...usage, num_turns: 1 }, now), antigravityUsage({ ...usage, status: "FAILURE" }, now),
    antigravityUsage({ ...usage, command: { ...usage.command, name: "chat" } }, now),
  ]) expect(output).toBeUndefined();
});
