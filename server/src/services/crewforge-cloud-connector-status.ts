import {
  crewforgeCloudConnectorEnrollmentStatus,
  type CrewforgeCloudConnectorEnrollmentStatus,
} from "./crewforge-cloud-connector-enrollment.js";
import {
  createCrewforgeCloudConnector,
  crewforgeCloudConnectorConfigFromEnv,
} from "./crewforge-cloud-connector.js";

export async function reconcileCrewforgeCloudConnectorEnrollmentStatus(
  env: NodeJS.ProcessEnv = process.env,
  request: typeof fetch = fetch,
): Promise<CrewforgeCloudConnectorEnrollmentStatus> {
  const local = crewforgeCloudConnectorEnrollmentStatus(env);
  if (!local.configured) return local;
  const config = crewforgeCloudConnectorConfigFromEnv(env);
  if (!config) return { ...local, configured: false, status: "not_configured" };
  try {
    const status = await createCrewforgeCloudConnector({ config, request }).getInstanceStatus();
    if (status === "active") return { ...local, configured: true, status: "active" };
    if (status === "suspended") return { ...local, configured: false, status: "suspended" };
    return { ...local, configured: false, status: "not_configured" };
  } catch {
    return { ...local, configured: false, status: "unverified" };
  }
}
