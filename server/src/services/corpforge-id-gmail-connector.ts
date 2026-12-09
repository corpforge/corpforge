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
  CorpforgeCloudConnectorError as CorpforgeIdConnectorError,
  createCorpforgeCloudConnector as createCorpforgeIdGmailConnector,
  corpforgeCloudConnectorCapabilitiesFromEnv as corpforgeIdGoogleConnectorCapabilitiesFromEnv,
  corpforgeCloudConnectorConfigFromEnv as corpforgeIdGmailConnectorConfigFromEnv,
} from "./corpforge-cloud-connector.js";

export type {
  CorpforgeCloudConnector as CorpforgeIdGmailConnector,
  CorpforgeCloudConnector as CorpforgeIdGoogleWorkspaceConnector,
  CorpforgeCloudConnectorConfig as CorpforgeIdGmailConnectorConfig,
  CorpforgeCloudConnectorEnvironment as CorpforgeIdConnectorEnvironment,
  CorpforgeCloudConnectorOperation as CorpforgeIdConnectorOperation,
  SealedGmailCredentials,
  SealedGoogleWorkspaceCredentials,
} from "./corpforge-cloud-connector.js";
