import { createHash } from "node:crypto";
import type { AdapterModel } from "@corpforge/adapter-utils";
import { models as DIRECT_MODELS } from "../index.js";
import { sortClaudeModels } from "./model-order.js";
import { fetchClaudeCodeModels } from "./sdk-models.js";

const ANTHROPIC_MODELS_ENDPOINT = "/v1/models";
const ANTHROPIC_MODELS_TIMEOUT_MS = 5000;
const ANTHROPIC_MODELS_CACHE_TTL_MS = 60_000;
const ANTHROPIC_API_VERSION = "2023-06-01";
const PUBLIC_CATALOG_URL = "https://models.dev/api.json";
const PUBLIC_CATALOG_TIMEOUT_MS = 4000;
const KEYLESS_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const KEYLESS_RETRY_TTL_MS = 5 * 60 * 1000;

/**
 * AWS Bedrock model IDs — region-qualified identifiers required by the Bedrock API. Listed in
 * the order the picker shows them (see model-order.ts): newest release of each family first,
 * then older releases grouped by family.
 */
const BEDROCK_MODELS: AdapterModel[] = [
  // Fable 5.1's documented geo inference ID carries no -v1 suffix, unlike earlier entries.
  { id: "us.anthropic.claude-fable-5-1", label: "Bedrock Fable 5.1" },
  { id: "us.anthropic.claude-opus-5-5", label: "Bedrock Opus 5.5" },
  // Sonnet 5.5's documented Bedrock ID is dateless, like Fable 5.1 and Opus 5.5.
  { id: "us.anthropic.claude-sonnet-5-5", label: "Bedrock Sonnet 5.5" },
  { id: "us.anthropic.claude-haiku-4-5-20251001-v1:0", label: "Bedrock Haiku 4.5" },
  { id: "us.anthropic.claude-fable-5", label: "Bedrock Fable 5" },
  { id: "us.anthropic.claude-opus-5", label: "Bedrock Opus 5" },
  { id: "us.anthropic.claude-opus-4-8", label: "Bedrock Opus 4.8" },
  { id: "us.anthropic.claude-opus-4-7", label: "Bedrock Opus 4.7" },
  { id: "us.anthropic.claude-opus-4-6-v1", label: "Bedrock Opus 4.6" },
  { id: "us.anthropic.claude-sonnet-5", label: "Bedrock Sonnet 5" },
  { id: "us.anthropic.claude-sonnet-4-6", label: "Bedrock Sonnet 4.6" },
  { id: "us.anthropic.claude-sonnet-4-5-20250929-v2:0", label: "Bedrock Sonnet 4.5" },
];

let catalogCached: { url: string; expiresAt: number; models: AdapterModel[]; fromClaudeCode: boolean } | null =
  null;
let cached: { keyFingerprint: string; baseUrl: string; expiresAt: number; models: AdapterModel[] } | null = null;

export function isBedrockAuth(env: Record<string, string | undefined>): boolean {
  return (
    env.CLAUDE_CODE_USE_BEDROCK === "1" ||
    env.CLAUDE_CODE_USE_BEDROCK === "true" ||
    (typeof env.ANTHROPIC_BEDROCK_BASE_URL === "string" &&
      env.ANTHROPIC_BEDROCK_BASE_URL.trim().length > 0)
  );
}

function fingerprint(apiKey: string): string {
  const digest = createHash("sha256").update(apiKey).digest("base64url").slice(0, 16);
  return `${apiKey.length}:${digest}`;
}

function dedupeModels(models: AdapterModel[]): AdapterModel[] {
  const seen = new Set<string>();
  const deduped: AdapterModel[] = [];
  for (const model of models) {
    const id = model.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    deduped.push({ id, label: model.label.trim() || id });
  }
  return deduped;
}

function mergedWithFallback(models: AdapterModel[]): AdapterModel[] {
  // The Anthropic API returns models in its own order; the picker shows the curated one.
  return sortClaudeModels(dedupeModels([
    ...models,
    ...DIRECT_MODELS,
  ]));
}

function resolveAnthropicApiKey(): string | null {
  const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
  return apiKey && apiKey.length > 0 ? apiKey : null;
}

function resolveAnthropicBaseUrl(): string {
  const baseUrl = process.env.ANTHROPIC_BASE_URL?.trim();
  return baseUrl && baseUrl.length > 0 ? baseUrl.replace(/\/+$/, "") : "https://api.anthropic.com";
}

async function fetchAnthropicModels(apiKey: string, baseUrl: string): Promise<AdapterModel[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), ANTHROPIC_MODELS_TIMEOUT_MS);
  try {
    const response = await fetch(`${baseUrl}${ANTHROPIC_MODELS_ENDPOINT}`, {
      headers: {
        "anthropic-version": ANTHROPIC_API_VERSION,
        "x-api-key": apiKey,
      },
      signal: controller.signal,
    });
    if (!response.ok) return [];

    const payload = (await response.json()) as { data?: unknown };
    const data = Array.isArray(payload.data) ? payload.data : [];
    const models: AdapterModel[] = [];
    for (const item of data) {
      if (typeof item !== "object" || item === null) continue;
      const record = item as { id?: unknown; display_name?: unknown };
      if (typeof record.id !== "string" || record.id.trim().length === 0) continue;
      const displayName =
        typeof record.display_name === "string" && record.display_name.trim().length > 0
          ? record.display_name
          : record.id;
      models.push({
        id: record.id,
        label: displayName,
      });
    }
    return dedupeModels(models);
  } catch (error) {
    console.warn("[corpforge] Claude model discovery failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

function resolveCatalogUrl(): string {
  const url = process.env.CORPFORGE_CLAUDE_MODELS_CATALOG_URL?.trim();
  return url && url.length > 0 ? url : PUBLIC_CATALOG_URL;
}

/**
 * Public models.dev catalog (no API key needed). Only the `anthropic` provider's bare `claude-*`
 * aliases are kept: dated snapshots (`-20251001`) would only duplicate the alias in the picker.
 */
async function fetchPublicCatalogModels(url: string): Promise<AdapterModel[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PUBLIC_CATALOG_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) return [];
    const payload = (await response.json()) as { anthropic?: { models?: unknown } } | null;
    const raw = payload?.anthropic?.models;
    if (typeof raw !== "object" || raw === null) return [];
    const models: AdapterModel[] = [];
    for (const [key, value] of Object.entries(raw)) {
      const record = (typeof value === "object" && value !== null ? value : {}) as { id?: unknown; name?: unknown };
      const id = typeof record.id === "string" ? record.id.trim() : key.trim();
      if (!id.startsWith("claude-") || /-\d{8}$/.test(id) || id.endsWith("-latest")) continue;
      const name = typeof record.name === "string" && record.name.trim().length > 0 ? record.name.trim() : id;
      models.push({ id, label: name });
    }
    return dedupeModels(models);
  } catch (error) {
    console.warn("[corpforge] Claude public model catalog failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

let keylessInFlight: Promise<AdapterModel[]> | null = null;

/**
 * Without an API key: ask Claude Code first and show exactly its list. If it gives none, use the
 * public catalog merged with the fixed list, then the fixed list alone. Only a Claude Code answer
 * is cached for a day; anything degraded is retried after a few minutes.
 */
async function loadKeylessModels(forceRefresh: boolean): Promise<AdapterModel[]> {
  const url = resolveCatalogUrl();
  const now = Date.now();
  if (!forceRefresh && catalogCached && catalogCached.url === url && catalogCached.expiresAt > now) {
    return catalogCached.models;
  }
  if (keylessInFlight) return keylessInFlight;
  keylessInFlight = (async () => {
    const remember = (models: AdapterModel[], fromClaudeCode: boolean) => {
      const ttl = fromClaudeCode ? KEYLESS_CACHE_TTL_MS : KEYLESS_RETRY_TTL_MS;
      catalogCached = { url, expiresAt: Date.now() + ttl, models, fromClaudeCode };
      return models;
    };
    const previous = catalogCached?.url === url ? catalogCached : null;

    const reported = await fetchClaudeCodeModels();
    // Exactly what Claude Code reports: a model it does not support is not offered.
    if (reported.length > 0) return remember(sortClaudeModels(dedupeModels(reported)), true);
    // A Claude Code answer we already have is better than the public catalog.
    if (previous?.fromClaudeCode) {
      catalogCached = { ...previous, expiresAt: Date.now() + KEYLESS_RETRY_TTL_MS };
      return previous.models;
    }
    const published = await fetchPublicCatalogModels(url);
    if (published.length > 0) return remember(mergedWithFallback(published), false);
    return remember(previous?.models ?? sortClaudeModels(dedupeModels(DIRECT_MODELS)), false);
  })().finally(() => {
    keylessInFlight = null;
  });
  return keylessInFlight;
}

async function loadClaudeModels(options?: { forceRefresh?: boolean }): Promise<AdapterModel[]> {
  if (isBedrockAuth(process.env)) return sortClaudeModels(dedupeModels(BEDROCK_MODELS));

  const fallback = sortClaudeModels(dedupeModels(DIRECT_MODELS));
  const apiKey = resolveAnthropicApiKey();
  if (!apiKey) return loadKeylessModels(options?.forceRefresh === true);

  const now = Date.now();
  const baseUrl = resolveAnthropicBaseUrl();
  const keyFingerprint = fingerprint(apiKey);
  if (
    options?.forceRefresh !== true &&
    cached &&
    cached.keyFingerprint === keyFingerprint &&
    cached.baseUrl === baseUrl &&
    cached.expiresAt > now
  ) {
    return cached.models;
  }

  const fetched = await fetchAnthropicModels(apiKey, baseUrl);
  if (fetched.length > 0) {
    const merged = mergedWithFallback(fetched);
    cached = {
      keyFingerprint,
      baseUrl,
      expiresAt: now + ANTHROPIC_MODELS_CACHE_TTL_MS,
      models: merged,
    };
    return merged;
  }

  if (cached && cached.keyFingerprint === keyFingerprint && cached.baseUrl === baseUrl && cached.models.length > 0) {
    return cached.models;
  }

  return fallback;
}

/**
 * Return the model list appropriate for the current auth mode.
 * When Bedrock env vars are detected, returns Bedrock-native model IDs;
 * otherwise returns standard Anthropic API model IDs.
 */
export async function listClaudeModels(): Promise<AdapterModel[]> {
  return loadClaudeModels();
}

export async function refreshClaudeModels(): Promise<AdapterModel[]> {
  return loadClaudeModels({ forceRefresh: true });
}

export function resetClaudeModelsCacheForTests() {
  cached = null;
  catalogCached = null;
  keylessInFlight = null;
}

/** Check whether a model ID is a Bedrock-native identifier (not an Anthropic API short name). */
/** Bedrock model IDs use region-qualified prefixes (e.g. us.anthropic.*, eu.anthropic.*) or ARNs. */
export function isBedrockModelId(model: string): boolean {
  return /^\w+\.anthropic\./.test(model) || model.startsWith("arn:aws:bedrock:");
}
