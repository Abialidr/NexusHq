import test from "node:test";
import assert from "node:assert/strict";
import { compareAccountPriority, quotaState, parseAccountAuth } from "./cli-accounts.ts";
import { agyProfileHome, withAgyProfile } from "./agy-profile.ts";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";

test("CLI account identity reads the provider-reported email, never guessed from account labels", () => {
  assert.deepEqual(parseAccountAuth("agy_cli", { code: 0, stdout: "Signed in as first@example.com (Google OAuth).", stderr: "" }), { authenticated: true, accountEmail: "first@example.com" });
  assert.deepEqual(parseAccountAuth("claude_cli", { code: 0, stdout: JSON.stringify({ loggedIn: true, email: "second@example.com" }), stderr: "" }), { authenticated: true, accountEmail: "second@example.com" });
  assert.deepEqual(parseAccountAuth("codex_cli", { code: 0, stdout: "", stderr: "Logged in using ChatGPT" }), { authenticated: true, accountEmail: null });
  assert.deepEqual(parseAccountAuth("agy_cli", { code: 1, stdout: "Not logged in", stderr: "" }), { authenticated: false, accountEmail: null });
});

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

test("extra AGY profiles force their own file authentication storage; default keeps keyring", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "nexushq-agy-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.mock.method(os, "homedir", () => root);
  const command = { file: "agy.exe", prefix: [] };
  const first = withAgyProfile(command, "11111111-1111-1111-1111-111111111111");
  const second = withAgyProfile(command, "22222222-2222-2222-2222-222222222222");
  assert.equal(first.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
  assert.equal(second.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
  assert.notEqual(first.env?.USERPROFILE, second.env?.USERPROFILE);
  assert.deepEqual(first.prefix, ["--no-server"]);
  assert.equal(withAgyProfile(command, "agy_cli"), command);
});
