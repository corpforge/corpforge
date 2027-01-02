import { createHmac } from "node:crypto";
import { resolveDecisionSigningSecret } from "./decision-signing.js";

export const PROVIDER_LIMIT_IDENTITY_KEY = "providerLimitIdentity";
export const DEFAULT_MODEL = "default";
const MODEL_ARGUMENT_RE = /^(?:-m|-p|--model|--profile)(?:=|$)|\bmodel(?:_provider)?\s*=/;

export type ProviderLimitIdentity = { account: string; model: string };

export function configuredProviderModel(config: Record<string, unknown>): string | null {
  const args = [config.extraArgs, config.args].flatMap(value => Array.isArray(value) ? value : typeof value === "string" ? value.split(/\s+/) : []);
  if (args.some(argument => typeof argument === "string" && MODEL_ARGUMENT_RE.test(argument))) return null;
  return typeof config.model === "string" && config.model.trim() ? config.model.trim() : DEFAULT_MODEL;
}

export function describeProviderModel(model: string): string {
  return model === DEFAULT_MODEL ? "the default model" : model;
}

export function providerLimitAccount(accountKey: string | null | undefined): string | null {
  if (!accountKey) return null;
  const digest = createHmac("sha256", resolveDecisionSigningSecret()).update("provider-account-v1:").update(accountKey).digest("hex");
  return `v1:hmac-sha256:${digest}`;
}

export function providerLimitIdentity(accountKey: string | null | undefined, model: string | null): ProviderLimitIdentity | null {
  const account = providerLimitAccount(accountKey);
  return account && model ? { account, model } : null;
}

export function readProviderLimitAccount(value: unknown): string | null {
  const account = value && typeof value === "object" ? (value as Record<string, unknown>).account : null;
  return typeof account === "string" && account ? account : null;
}

export function readProviderLimitIdentity(value: unknown): ProviderLimitIdentity | null {
  if (!value || typeof value !== "object") return null;
  const { account, model } = value as Record<string, unknown>;
  return typeof account === "string" && account && typeof model === "string" && model ? { account, model } : null;
}

export function providerLimitIdentityKey(identity: ProviderLimitIdentity | null | undefined): string | null {
  return identity ? `${identity.account}:${identity.model}` : null;
}

export function withoutProviderLimitIdentity<T extends { contextSnapshot?: unknown }>(run: T): T {
  const context = run.contextSnapshot;
  if (!context || typeof context !== "object" || !(PROVIDER_LIMIT_IDENTITY_KEY in context)) return run;
  const { [PROVIDER_LIMIT_IDENTITY_KEY]: _identity, ...contextSnapshot } = context as Record<string, unknown>;
  return { ...run, contextSnapshot };
}
