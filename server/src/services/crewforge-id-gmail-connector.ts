/**
 * @deprecated Crewforge ID is identity-only. Import the Crewforge Cloud
 * connector names from `crewforge-cloud-connector.ts` for new code.
 *
 * These aliases keep source compatibility while deployments and persisted app
 * definitions move from the former Crewforge ID broker prototype.
 */
export {
  GMAIL_CONNECTOR_SCOPES,
  GMAIL_MCP_URL,
  GOOGLE_WORKSPACE_CONNECTOR_PROFILES,
  CrewforgeCloudConnectorError as CrewforgeIdConnectorError,
  createCrewforgeCloudConnector as createCrewforgeIdGmailConnector,
  crewforgeCloudConnectorCapabilitiesFromEnv as crewforgeIdGoogleConnectorCapabilitiesFromEnv,
  crewforgeCloudConnectorConfigFromEnv as crewforgeIdGmailConnectorConfigFromEnv,
} from "./crewforge-cloud-connector.js";

export type {
  CrewforgeCloudConnector as CrewforgeIdGmailConnector,
  CrewforgeCloudConnector as CrewforgeIdGoogleWorkspaceConnector,
  CrewforgeCloudConnectorConfig as CrewforgeIdGmailConnectorConfig,
  CrewforgeCloudConnectorEnvironment as CrewforgeIdConnectorEnvironment,
  CrewforgeCloudConnectorOperation as CrewforgeIdConnectorOperation,
  SealedGmailCredentials,
  SealedGoogleWorkspaceCredentials,
} from "./crewforge-cloud-connector.js";
