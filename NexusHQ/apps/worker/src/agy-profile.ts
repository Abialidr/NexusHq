import os from "node:os";
import path from "node:path";
import { mkdirSync } from "node:fs";
import type { Resolved } from "./proc.ts";

// AGY stores login tokens in a shared OS keyring unless file-token storage is forced.
// Extra profiles use isolated local credential files and their own embedded server; the default keeps its normal keyring.
export function agyProfileHome(accountId?: string): string {
  if (!accountId || accountId === "agy_cli") return os.homedir();
  if (!/^[0-9a-f-]{36}$/.test(accountId)) throw new Error("Invalid AGY account ID");
  return path.join(os.homedir(), ".nexushq", "agy-profiles", accountId);
}

export function withAgyProfile(command: Resolved, accountId?: string): Resolved {
  if (!accountId || accountId === "agy_cli") return command;
  const home = agyProfileHome(accountId);
  mkdirSync(home, { recursive: true });
  return { ...command, prefix: [...command.prefix, "--no-server"], env: {
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
  } };
}
