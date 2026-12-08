import os from "node:os";
import path from "node:path";

export const DEFAULT_CORPFORGE_INSTANCE_ID = "default";
export const CORPFORGE_CONFIG_BASENAME = "config.json";
export const CORPFORGE_ENV_FILENAME = ".env";

const PATH_SEGMENT_RE = /^[a-zA-Z0-9_-]+$/;

export function expandHomePrefix(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.resolve(os.homedir(), value.slice(2));
  return value;
}

export function resolveCorpforgeHomeDir(homeOverride?: string): string {
  const raw = homeOverride?.trim() || process.env.CORPFORGE_HOME?.trim();
  if (raw) return path.resolve(expandHomePrefix(raw));
  return path.resolve(os.homedir(), ".corpforge");
}

export function resolveCorpforgeInstanceId(instanceIdOverride?: string): string {
  const raw = instanceIdOverride?.trim() || process.env.CORPFORGE_INSTANCE_ID?.trim() || DEFAULT_CORPFORGE_INSTANCE_ID;
  if (!PATH_SEGMENT_RE.test(raw)) {
    throw new Error(`Invalid CORPFORGE_INSTANCE_ID '${raw}'.`);
  }
  return raw;
}

export function resolveCorpforgeInstanceRoot(input: {
  homeDir?: string;
  instanceId?: string;
} = {}): string {
  return path.resolve(resolveCorpforgeHomeDir(input.homeDir), "instances", resolveCorpforgeInstanceId(input.instanceId));
}

export function resolveCorpforgeInstanceConfigPath(input: {
  homeDir?: string;
  instanceId?: string;
} = {}): string {
  return path.resolve(resolveCorpforgeInstanceRoot(input), CORPFORGE_CONFIG_BASENAME);
}

export function resolveCorpforgeConfigPathForInstance(input: {
  homeDir?: string;
  instanceId?: string;
} = {}): string {
  return resolveCorpforgeInstanceConfigPath(input);
}

export function resolveCorpforgeEnvPathForConfig(configPath: string): string {
  return path.resolve(path.dirname(configPath), CORPFORGE_ENV_FILENAME);
}

export function resolveDefaultEmbeddedPostgresDir(input: {
  homeDir?: string;
  instanceId?: string;
} = {}): string {
  return path.resolve(resolveCorpforgeInstanceRoot(input), "db");
}

export function resolveDefaultLogsDir(input: {
  homeDir?: string;
  instanceId?: string;
} = {}): string {
  return path.resolve(resolveCorpforgeInstanceRoot(input), "logs");
}

export function resolveDefaultSecretsKeyFilePath(input: {
  homeDir?: string;
  instanceId?: string;
} = {}): string {
  return path.resolve(resolveCorpforgeInstanceRoot(input), "secrets", "master.key");
}

export function resolveDefaultStorageDir(input: {
  homeDir?: string;
  instanceId?: string;
} = {}): string {
  return path.resolve(resolveCorpforgeInstanceRoot(input), "data", "storage");
}

export function resolveDefaultBackupDir(input: {
  homeDir?: string;
  instanceId?: string;
} = {}): string {
  return path.resolve(resolveCorpforgeInstanceRoot(input), "data", "backups");
}

export function resolveHomeAwarePath(value: string): string {
  return path.resolve(expandHomePrefix(value));
}
