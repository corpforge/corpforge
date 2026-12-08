/**
 * @deprecated CorpForge ID is identity-only. Import the CorpForge Cloud
 * connector names from `corpforge-cloud-connector.ts` for new code.
 *
 * These aliases keep source compatibility while deployments and persisted app
 * definitions move from the former CorpForge ID broker prototype.
 */
export {
  GMAIL_CONNECTOR_SCOPES,
  GMAIL_MCP_URL,
  GOOGLE_WORKSPACE_CONNECTOR_PROFILES,
  CorpForgeCloudConnectorError as CorpForgeIdConnectorError,
  createCorpForgeCloudConnector as createCorpForgeIdGmailConnector,
  corpforgeCloudConnectorCapabilitiesFromEnv as corpforgeIdGoogleConnectorCapabilitiesFromEnv,
  corpforgeCloudConnectorConfigFromEnv as corpforgeIdGmailConnectorConfigFromEnv,
} from "./corpforge-cloud-connector.js";

export type {
  CorpForgeCloudConnector as CorpForgeIdGmailConnector,
  CorpForgeCloudConnector as CorpForgeIdGoogleWorkspaceConnector,
  CorpForgeCloudConnectorConfig as CorpForgeIdGmailConnectorConfig,
  CorpForgeCloudConnectorEnvironment as CorpForgeIdConnectorEnvironment,
  CorpForgeCloudConnectorOperation as CorpForgeIdConnectorOperation,
  SealedGmailCredentials,
  SealedGoogleWorkspaceCredentials,
} from "./corpforge-cloud-connector.js";
