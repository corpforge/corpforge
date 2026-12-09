import { describe, expect, it } from "vitest";
import {
  getCloudStackContext,
  isCloudManagedInstance,
  isCloudStagingInstance,
  type CloudInstanceEnv,
} from "../services/cloud-instance.js";

describe("isCloudManagedInstance", () => {
  it("unifies both prior signals without weakening either restrictive floor", () => {
    const cases: CloudInstanceEnv[] = [
      {},
      { CORPFORGE_CLOUD_TENANT_SERVER_TOKEN: "tenant-token" },
      { CORPFORGE_MANAGED_CONFIG: "" },
      {
        CORPFORGE_CLOUD_TENANT_SERVER_TOKEN: "tenant-token",
        CORPFORGE_MANAGED_CONFIG: "managed-document",
      },
    ];

    for (const env of cases) {
      const priorTokenFloor = Boolean(env.CORPFORGE_CLOUD_TENANT_SERVER_TOKEN?.trim());
      const priorManagedConfigFloor = env.CORPFORGE_MANAGED_CONFIG !== undefined;
      const canonicalFloor = isCloudManagedInstance(env);

      expect(canonicalFloor).toBe(priorTokenFloor || priorManagedConfigFloor);
      expect(canonicalFloor || !priorTokenFloor).toBe(true);
      expect(canonicalFloor || !priorManagedConfigFloor).toBe(true);
    }
  });

  it("does not treat a blank tenant token alone as a managed signal", () => {
    expect(isCloudManagedInstance({ CORPFORGE_CLOUD_TENANT_SERVER_TOKEN: "   " })).toBe(false);
  });
});

describe("isCloudStagingInstance", () => {
  it("requires both a managed instance and a provisioner-owned staging hostname", () => {
    expect(isCloudStagingInstance({
      CORPFORGE_CLOUD_TENANT_SERVER_TOKEN: "tenant-token",
      CORPFORGE_PRIMARY_HOST: " team.staging.corpforge.app ",
    })).toBe(true);
    expect(isCloudStagingInstance({
      CORPFORGE_MANAGED_CONFIG: "managed-document",
      CORPFORGE_PRIMARY_HOST: "team.staging.corpforge.app",
    })).toBe(true);
    expect(isCloudStagingInstance({ CORPFORGE_PRIMARY_HOST: "team.staging.corpforge.app" })).toBe(false);
  });

  it.each([undefined, "", "team.corpforge.app", "localhost", "staging.example.com", "team.staging.corpforge.app.evil.com"])(
    "keeps production restrictions with primary host %s",
    (primaryHost) => {
      expect(isCloudStagingInstance({
        CORPFORGE_CLOUD_TENANT_SERVER_TOKEN: "tenant-token",
        CORPFORGE_PRIMARY_HOST: primaryHost,
        NODE_ENV: "development",
      })).toBe(false);
    },
  );
});

describe("getCloudStackContext", () => {
  it("returns null outside CorpForge Cloud even when stray stack metadata exists", () => {
    expect(getCloudStackContext({ CORPFORGE_STACK_SLUG: "stray-stack" })).toBeNull();
  });

  it("returns normalized provisioner metadata for cloud instances", () => {
    expect(getCloudStackContext({
      CORPFORGE_CLOUD_TENANT_SERVER_TOKEN: "tenant-token",
      CORPFORGE_CLOUD_STACK_ID: " stack-1 ",
      CORPFORGE_STACK_SLUG: " acme ",
      CORPFORGE_CLOUD_ACCOUNT_GROUP_ID: " account-group-1 ",
      CORPFORGE_PRIMARY_HOST: " acme.corpforge.app ",
      CORPFORGE_CLOUD_API_ORIGIN: " https://app.corpforge.app ",
    })).toEqual({
      stackId: "stack-1",
      stackSlug: "acme",
      accountGroupId: "account-group-1",
      primaryHost: "acme.corpforge.app",
      cloudOrigin: "https://app.corpforge.app",
    });
  });

  it("represents missing managed metadata explicitly without failing health checks", () => {
    expect(getCloudStackContext({ CORPFORGE_MANAGED_CONFIG: "managed-document" })).toEqual({
      stackId: null,
      stackSlug: null,
      accountGroupId: null,
      primaryHost: null,
      cloudOrigin: null,
    });
  });
});
