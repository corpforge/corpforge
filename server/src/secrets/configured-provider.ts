import { SECRET_PROVIDERS, type SecretProvider } from "@crewforge/shared";

export function getConfiguredSecretProvider(): SecretProvider {
  const configuredProvider = process.env.CREWFORGE_SECRETS_PROVIDER;
  return configuredProvider && SECRET_PROVIDERS.includes(configuredProvider as SecretProvider)
    ? configuredProvider as SecretProvider
    : "local_encrypted";
}
