import { asStringArray } from "@corpforge/adapter-utils/server-utils";

export const EXTRA_ARGS_UNSUPPORTED_CODE = "antigravity_extra_args_unsupported";

const FALSE_VALUE_RE = /^(?:0|f|false)$/i;

export function readAntigravityExtraArgs(config: Record<string, unknown>): string[] {
  const extraArgs = asStringArray(config.extraArgs);
  return extraArgs.length > 0 ? extraArgs : asStringArray(config.args);
}

export function findSharedStoreOption(extraArgs: string[]): string | null {
  for (const [index, arg] of extraArgs.entries()) {
    const match = /^--?(app_data_dir|gemini_dir|server|no-server)(?:=(.*))?$/s.exec(arg.trim());
    if (!match) continue;
    const [, name, value = extraArgs[index + 1] ?? ""] = match;
    if (name !== "no-server") return `--${name}`;
    if (FALSE_VALUE_RE.test(value.trim())) return "--no-server=false";
  }
  return null;
}

export function sharedStoreOptionMessage(option: string): string {
  return `Remove \`${option}\` from the agent's extra arguments. It can connect the run to a conversation store that CorpForge does not control.`;
}
