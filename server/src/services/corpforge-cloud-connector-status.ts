import {
  corpforgeCloudConnectorEnrollmentStatus,
  type CorpforgeCloudConnectorEnrollmentStatus,
} from "./corpforge-cloud-connector-enrollment.js";
import {
  createCorpforgeCloudConnector,
  corpforgeCloudConnectorConfigFromEnv,
} from "./corpforge-cloud-connector.js";

export async function reconcileCorpforgeCloudConnectorEnrollmentStatus(
  env: NodeJS.ProcessEnv = process.env,
  request: typeof fetch = fetch,
): Promise<CorpforgeCloudConnectorEnrollmentStatus> {
  const local = corpforgeCloudConnectorEnrollmentStatus(env);
  if (!local.configured) return local;
  const config = corpforgeCloudConnectorConfigFromEnv(env);
  if (!config) return { ...local, configured: false, status: "not_configured" };
  try {
    const status = await createCorpforgeCloudConnector({ config, request }).getInstanceStatus();
    if (status === "active") return { ...local, configured: true, status: "active" };
    if (status === "suspended") return { ...local, configured: false, status: "suspended" };
    return { ...local, configured: false, status: "not_configured" };
  } catch {
    return { ...local, configured: false, status: "unverified" };
  }
}
