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

export function resolveCorpForgeHomeDir(homeOverride?: string): string {
  const raw = homeOverride?.trim() || process.env.CORPFORGE_HOME?.trim();
  if (raw) return path.resolve(expandHomePrefix(raw));
  return path.resolve(os.homedir(), ".corpforge");
}

export function resolveCorpForgeInstanceId(instanceIdOverride?: string): string {
  const raw = instanceIdOverride?.trim() || process.env.CORPFORGE_INSTANCE_ID?.trim() || DEFAULT_CORPFORGE_INSTANCE_ID;
  if (!PATH_SEGMENT_RE.test(raw)) {
    throw new Error(`Invalid CORPFORGE_INSTANCE_ID '${raw}'.`);
  }
  return raw;
}

export function resolveCorpForgeInstanceRoot(input: {
  homeDir?: string;
  instanceId?: string;
} = {}): string {
  return path.resolve(resolveCorpForgeHomeDir(input.homeDir), "instances", resolveCorpForgeInstanceId(input.instanceId));
}

export function resolveCorpForgeInstanceConfigPath(input: {
  homeDir?: string;
  instanceId?: string;
} = {}): string {
  return path.resolve(resolveCorpForgeInstanceRoot(input), CORPFORGE_CONFIG_BASENAME);
}

export function resolveCorpForgeConfigPathForInstance(input: {
  homeDir?: string;
  instanceId?: string;
} = {}): string {
  return resolveCorpForgeInstanceConfigPath(input);
}

export function resolveCorpForgeEnvPathForConfig(configPath: string): string {
  return path.resolve(path.dirname(configPath), CORPFORGE_ENV_FILENAME);
}

export function resolveDefaultEmbeddedPostgresDir(input: {
  homeDir?: string;
  instanceId?: string;
} = {}): string {
  return path.resolve(resolveCorpForgeInstanceRoot(input), "db");
}

export function resolveDefaultLogsDir(input: {
  homeDir?: string;
  instanceId?: string;
} = {}): string {
  return path.resolve(resolveCorpForgeInstanceRoot(input), "logs");
}

export function resolveDefaultSecretsKeyFilePath(input: {
  homeDir?: string;
  instanceId?: string;
} = {}): string {
  return path.resolve(resolveCorpForgeInstanceRoot(input), "secrets", "master.key");
}

export function resolveDefaultStorageDir(input: {
  homeDir?: string;
  instanceId?: string;
} = {}): string {
  return path.resolve(resolveCorpForgeInstanceRoot(input), "data", "storage");
}

export function resolveDefaultBackupDir(input: {
  homeDir?: string;
  instanceId?: string;
} = {}): string {
  return path.resolve(resolveCorpForgeInstanceRoot(input), "data", "backups");
}

export function resolveHomeAwarePath(value: string): string {
  return path.resolve(expandHomePrefix(value));
}
