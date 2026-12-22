import test from "node:test";
import assert from "node:assert/strict";
import { compareAccountPriority, quotaState } from "./cli-accounts.ts";
import { agyProfileHome } from "./agy-profile.ts";

test("primary takes precedence; backups sort by five-hour quota, unknown last", () => {
  const accounts = [{ index: 2, remaining: .9 }, { index: 1, remaining: .3 }, { index: 0, remaining: .1 }, { index: 3, remaining: -1 }];
  assert.deepEqual(accounts.sort(compareAccountPriority).map((a) => a.index), [0, 2, 1, 3]);
});

test("weekly exhaustion blocks an account even with five-hour quota", () => {
  const reset = new Date(Date.now() + 86400000).toISOString();
  const state = quotaState({
    id: "test", provider: "agy_cli", name: "Test", enabled: true, is_default: false,
    status: { quota: { groups: [{ name: "Gemini", buckets: [
      { window: "5h", remaining_fraction: .9, reset_time: reset },
      { window: "weekly", remaining_fraction: 0, reset_time: reset },
    ] }] } },
  });
  assert.equal(state.remaining, .9);
  assert.equal(state.wake, Date.parse(reset));
});

test("individual AGY account homes differ from the default and each other", () => {
  const first = "11111111-1111-1111-1111-111111111111";
  const second = "22222222-2222-2222-2222-222222222222";
  assert.notEqual(agyProfileHome(first), agyProfileHome(second));
  assert.notEqual(agyProfileHome(first), agyProfileHome("agy_cli"));
  assert.throws(() => agyProfileHome("../invalid"));
});
