import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  completeCrewforgeCloudConnectorEnrollment,
  loadCrewforgeCloudConnectorIdentity,
  crewforgeCloudConnectorEnrollmentStatus,
  crewforgeCloudConnectorIdentityPath,
  startCrewforgeCloudConnectorEnrollment,
} from "./crewforge-cloud-connector-enrollment.js";
import { crewforgeCloudConnectorConfigFromEnv } from "./crewforge-cloud-connector.js";
import { reconcileCrewforgeCloudConnectorEnrollmentStatus } from "./crewforge-cloud-connector-status.js";

describe("Crewforge Cloud self-host enrollment", () => {
  let root = "";
  let previousHome: string | undefined;
  let previousInstance: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "crewforge-cloud-connector-"));
    previousHome = process.env.CREWFORGE_HOME;
    previousInstance = process.env.CREWFORGE_INSTANCE_ID;
    process.env.CREWFORGE_HOME = root;
    process.env.CREWFORGE_INSTANCE_ID = "connector-test";
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.CREWFORGE_HOME;
    else process.env.CREWFORGE_HOME = previousHome;
    if (previousInstance === undefined) delete process.env.CREWFORGE_INSTANCE_ID;
    else process.env.CREWFORGE_INSTANCE_ID = previousInstance;
    rmSync(root, { recursive: true, force: true });
  });

  it("keeps private keys owner-only and activates only the matching one-time callback", async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const request = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push({ url, body });
      if (url.endsWith("/v1/connector/enrollments")) {
        return Response.json({
          enrollmentId: "enroll-test",
          verificationUrl: "https://my.example.test/connections/enroll?id=enroll-test",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }, { status: 201 });
      }
      const token = String(body.request);
      const claims = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
      expect(claims).toMatchObject({
        iss: loadCrewforgeCloudConnectorIdentity()?.instanceId,
        aud: "https://my.example.test/v1/connector/enrollment-claims",
        env: "development",
        op: "enroll",
      });
      expect(typeof claims.ah).toBe("string");
      return Response.json({
        id: loadCrewforgeCloudConnectorIdentity()?.instanceId,
        environment: "development",
        origins: ["https://private.example.test"],
      });
    });

    const pending = await startCrewforgeCloudConnectorEnrollment({
      origin: "https://private.example.test",
      env: {
        CREWFORGE_CLOUD_CONNECTOR_BASE_URL: "https://my.example.test",
        CREWFORGE_CLOUD_CONNECTOR_ENVIRONMENT: "development",
      },
      request: request as typeof fetch,
    });
    expect(pending.status).toBe("pending");
    expect(pending.verificationUrl).toBe("https://my.example.test/connections/enroll?id=enroll-test");
    expect(statSync(path.dirname(crewforgeCloudConnectorIdentityPath())).mode & 0o777).toBe(0o700);
    expect(statSync(crewforgeCloudConnectorIdentityPath()).mode & 0o777).toBe(0o600);
    expect(readFileSync(crewforgeCloudConnectorIdentityPath(), "utf8")).not.toContain("approval-code");

    await expect(completeCrewforgeCloudConnectorEnrollment({
      enrollmentId: "enroll-test",
      approvalCode: "approval-code",
      state: "wrong-state",
      request: request as typeof fetch,
    })).rejects.toThrow(/Invalid or expired/);

    const state = loadCrewforgeCloudConnectorIdentity()?.pending?.returnState;
    const active = await completeCrewforgeCloudConnectorEnrollment({
      enrollmentId: "enroll-test",
      approvalCode: "approval-code",
      state: state!,
      request: request as typeof fetch,
    });
    expect(active).toMatchObject({ configured: true, status: "active", origins: ["https://private.example.test"] });
    const config = crewforgeCloudConnectorConfigFromEnv({});
    expect(config).toMatchObject({ baseUrl: "https://my.example.test", environment: "development" });
    expect(requests).toHaveLength(2);

    const statusRequest = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toBe("https://my.example.test/v1/connector/instance-status");
      return Response.json({ active: false, status: "suspended" });
    });
    await expect(reconcileCrewforgeCloudConnectorEnrollmentStatus({}, statusRequest as typeof fetch)).resolves.toMatchObject({
      configured: false,
      status: "suspended",
      instanceId: active.instanceId,
    });
  });

  it("rejects non-loopback plain HTTP destinations before creating keys", async () => {
    await expect(startCrewforgeCloudConnectorEnrollment({
      origin: "http://private.example.test",
      request: vi.fn() as typeof fetch,
    })).rejects.toThrow(/requires HTTPS/);
    expect(crewforgeCloudConnectorEnrollmentStatus().status).toBe("not_configured");
  });

  it.each([
    "https://my.example.test/connections/enroll?id=another-enrollment",
    "https://my.example.test/connections/enroll",
    "https://my.example.test/connections/enroll?id=enroll-test&next=%2Faccount",
    "https://my.example.test/connections/enroll?id=enroll-test#fragment",
    "https://user@my.example.test/connections/enroll?id=enroll-test",
  ])("rejects an imprecise broker verification destination: %s", async (verificationUrl) => {
    await expect(startCrewforgeCloudConnectorEnrollment({
      origin: "https://private.example.test",
      env: {
        CREWFORGE_CLOUD_CONNECTOR_BASE_URL: "https://my.example.test",
        CREWFORGE_CLOUD_CONNECTOR_ENVIRONMENT: "development",
      },
      request: vi.fn(async () => Response.json({
        enrollmentId: "enroll-test",
        verificationUrl,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }, { status: 201 })) as typeof fetch,
    })).rejects.toThrow(/invalid enrollment destination/);
  });

  it("serializes overlapping starts and reuses one unexpired enrollment", async () => {
    let releaseBroker!: () => void;
    const brokerMayRespond = new Promise<void>((resolve) => {
      releaseBroker = resolve;
    });
    const request = vi.fn(async () => {
      await brokerMayRespond;
      return Response.json({
        enrollmentId: "enroll-shared",
        verificationUrl: "https://my.example.test/connections/enroll?id=enroll-shared",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }, { status: 201 });
    });
    const values = {
      origin: "https://private.example.test",
      companyId: "company-test",
      initiatedBy: "user:admin-test",
      env: {
        CREWFORGE_CLOUD_CONNECTOR_BASE_URL: "https://my.example.test",
        CREWFORGE_CLOUD_CONNECTOR_ENVIRONMENT: "development",
      },
      request: request as typeof fetch,
    };

    const first = startCrewforgeCloudConnectorEnrollment(values);
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    const second = startCrewforgeCloudConnectorEnrollment(values);
    releaseBroker();

    const [firstStatus, secondStatus] = await Promise.all([first, second]);
    expect(request).toHaveBeenCalledOnce();
    expect(firstStatus).toMatchObject({ status: "pending", verificationUrl: expect.stringContaining("enroll-shared") });
    expect(secondStatus).toEqual(firstStatus);
    expect(loadCrewforgeCloudConnectorIdentity()?.pending).toMatchObject({
      enrollmentId: "enroll-shared",
      companyId: "company-test",
      initiatedBy: "user:admin-test",
    });
    await expect(startCrewforgeCloudConnectorEnrollment({
      ...values,
      initiatedBy: "user:another-admin",
    })).rejects.toThrow(/another administrator/);
    await expect(startCrewforgeCloudConnectorEnrollment({
      ...values,
      companyId: "another-company",
    })).rejects.toThrow(/another company/);
    expect(request).toHaveBeenCalledOnce();
  });

  it("defaults an enrollment to the environment of the standard Cloud broker", () => {
    expect(crewforgeCloudConnectorEnrollmentStatus({})).toMatchObject({
      brokerBaseUrl: "https://my.crewforge.app",
      environment: "production",
    });
    expect(crewforgeCloudConnectorEnrollmentStatus({
      CREWFORGE_CLOUD_CONNECTOR_BASE_URL: "https://my-staging.crewforge.app",
    })).toMatchObject({ environment: "staging" });
    expect(crewforgeCloudConnectorEnrollmentStatus({
      CREWFORGE_CLOUD_CONNECTOR_BASE_URL: "https://test.crewforge.app",
    })).toMatchObject({ environment: "test" });
  });

  it.each(["development", "staging", "production"])("rejects %s identity at the test broker", (environment) => {
    expect(() => crewforgeCloudConnectorEnrollmentStatus({
      CREWFORGE_CLOUD_CONNECTOR_BASE_URL: "https://test.crewforge.app",
      CREWFORGE_CLOUD_CONNECTOR_ENVIRONMENT: environment,
    })).toThrow(/broker and environment do not match/);
  });

  it("persists test enrollment identity and signs requests for the test broker", async () => {
    const origin = "https://tenant.test.crewforge.app";
    const request = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (String(input).endsWith("/enrollments")) {
        expect(body).toMatchObject({ environment: "test", origin });
        return Response.json({ enrollmentId: "enroll-test", verificationUrl: "https://test.crewforge.app/connections/enroll?id=enroll-test", expiresAt: new Date(Date.now() + 60_000).toISOString() }, { status: 201 });
      }
      const claims = JSON.parse(Buffer.from(body.request.split(".")[1], "base64url").toString("utf8"));
      expect(claims).toMatchObject({ env: "test", aud: "https://test.crewforge.app/v1/connector/enrollment-claims" });
      return Response.json({ id: loadCrewforgeCloudConnectorIdentity()!.instanceId, environment: "test", origins: [origin] });
    });
    const env = { CREWFORGE_CLOUD_CONNECTOR_BASE_URL: "https://test.crewforge.app" };
    await startCrewforgeCloudConnectorEnrollment({ origin, env, request: request as typeof fetch });
    const pending = loadCrewforgeCloudConnectorIdentity()!;
    await completeCrewforgeCloudConnectorEnrollment({ enrollmentId: "enroll-test", approvalCode: "approval-code", state: pending.pending!.returnState, env, request: request as typeof fetch });
    expect(crewforgeCloudConnectorConfigFromEnv(env)).toMatchObject({ environment: "test", baseUrl: "https://test.crewforge.app", instanceId: pending.instanceId });
  });

  it("rotates a non-active identity instead of mixing enrollment targets", async () => {
    const origin = "https://private.example.test";
    const productionRequest = vi.fn(async () => Response.json({
      enrollmentId: "enroll-production",
      verificationUrl: "https://my.crewforge.app/connections/enroll?id=enroll-production",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }, { status: 201 }));
    await startCrewforgeCloudConnectorEnrollment({
      origin,
      env: { CREWFORGE_CLOUD_CONNECTOR_BASE_URL: "https://my.crewforge.app" },
      request: productionRequest as typeof fetch,
    });
    const productionIdentity = loadCrewforgeCloudConnectorIdentity()!;

    expect(crewforgeCloudConnectorEnrollmentStatus({
      CREWFORGE_CLOUD_CONNECTOR_BASE_URL: "https://my-staging.crewforge.app",
    })).toEqual({
      configured: false,
      status: "unverified",
      brokerBaseUrl: "https://my-staging.crewforge.app",
      instanceId: null,
      environment: "staging",
      origins: [],
    });

    const stagingRequest = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe("https://my-staging.crewforge.app/v1/connector/enrollments");
      expect(JSON.parse(String(init?.body))).toMatchObject({ environment: "staging", origin });
      return Response.json({
        enrollmentId: "enroll-staging",
        verificationUrl: "https://my-staging.crewforge.app/connections/enroll?id=enroll-staging",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }, { status: 201 });
    });
    const stagingStatus = await startCrewforgeCloudConnectorEnrollment({
      origin,
      env: { CREWFORGE_CLOUD_CONNECTOR_BASE_URL: "https://my-staging.crewforge.app" },
      request: stagingRequest as typeof fetch,
    });
    const stagingIdentity = loadCrewforgeCloudConnectorIdentity()!;

    expect(stagingStatus).toMatchObject({
      status: "pending",
      brokerBaseUrl: "https://my-staging.crewforge.app",
      environment: "staging",
      verificationUrl: "https://my-staging.crewforge.app/connections/enroll?id=enroll-staging",
    });
    expect(stagingIdentity.instanceId).not.toBe(productionIdentity.instanceId);
    expect(stagingIdentity.signPublicKey).not.toBe(productionIdentity.signPublicKey);
    expect(stagingIdentity.sealPublicKey).not.toBe(productionIdentity.sealPublicKey);
    expect(stagingRequest).toHaveBeenCalledOnce();
  });

  it("fails closed when the configured target changes during callback or after activation", async () => {
    const origin = "https://private.example.test";
    const productionEnv = {
      CREWFORGE_CLOUD_CONNECTOR_BASE_URL: "https://my.crewforge.app",
      CREWFORGE_CLOUD_CONNECTOR_ENVIRONMENT: "production",
    };
    const request = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith("/v1/connector/enrollments")) {
        return Response.json({
          enrollmentId: "enroll-production",
          verificationUrl: "https://my.crewforge.app/connections/enroll?id=enroll-production",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }, { status: 201 });
      }
      return Response.json({
        id: loadCrewforgeCloudConnectorIdentity()?.instanceId,
        environment: "production",
        origins: [origin],
      });
    });
    await startCrewforgeCloudConnectorEnrollment({ origin, env: productionEnv, request: request as typeof fetch });
    const pending = loadCrewforgeCloudConnectorIdentity()!;
    const changedTargetRequest = vi.fn();

    await expect(completeCrewforgeCloudConnectorEnrollment({
      enrollmentId: "enroll-production",
      approvalCode: "approval-code",
      state: pending.pending!.returnState,
      env: {
        CREWFORGE_CLOUD_CONNECTOR_BASE_URL: "https://my-staging.crewforge.app",
        CREWFORGE_CLOUD_CONNECTOR_ENVIRONMENT: "staging",
      },
      request: changedTargetRequest as typeof fetch,
    })).rejects.toThrow(/Invalid or expired/);
    expect(changedTargetRequest).not.toHaveBeenCalled();

    await completeCrewforgeCloudConnectorEnrollment({
      enrollmentId: "enroll-production",
      approvalCode: "approval-code",
      state: pending.pending!.returnState,
      env: productionEnv,
      request: request as typeof fetch,
    });
    const activeIdentity = loadCrewforgeCloudConnectorIdentity()!;
    const activeSwitchRequest = vi.fn();
    const stagingEnv = {
      CREWFORGE_CLOUD_CONNECTOR_BASE_URL: "https://my-staging.crewforge.app",
      CREWFORGE_CLOUD_CONNECTOR_ENVIRONMENT: "staging",
    };

    await expect(startCrewforgeCloudConnectorEnrollment({
      origin,
      env: stagingEnv,
      request: activeSwitchRequest as typeof fetch,
    })).rejects.toThrow(/another target/);
    expect(activeSwitchRequest).not.toHaveBeenCalled();
    expect(loadCrewforgeCloudConnectorIdentity()).toEqual(activeIdentity);
    expect(crewforgeCloudConnectorConfigFromEnv(stagingEnv)).toBeNull();
  });

  it("treats managed environment identity as an atomic override of local identity", async () => {
    const origin = "https://private.example.test";
    const productionEnv = {
      CREWFORGE_CLOUD_CONNECTOR_BASE_URL: "https://my.crewforge.app",
      CREWFORGE_CLOUD_CONNECTOR_ENVIRONMENT: "production",
    };
    const request = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith("/v1/connector/enrollments")) {
        return Response.json({
          enrollmentId: "enroll-production",
          verificationUrl: "https://my.crewforge.app/connections/enroll?id=enroll-production",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }, { status: 201 });
      }
      return Response.json({
        id: loadCrewforgeCloudConnectorIdentity()?.instanceId,
        environment: "production",
        origins: [origin],
      });
    });
    await startCrewforgeCloudConnectorEnrollment({ origin, env: productionEnv, request: request as typeof fetch });
    const pending = loadCrewforgeCloudConnectorIdentity()!;
    await completeCrewforgeCloudConnectorEnrollment({
      enrollmentId: "enroll-production",
      approvalCode: "approval-code",
      state: pending.pending!.returnState,
      env: productionEnv,
      request: request as typeof fetch,
    });
    const localIdentity = loadCrewforgeCloudConnectorIdentity()!;

    const managedEnv = {
      CREWFORGE_CLOUD_CONNECTOR_INSTANCE_ID: "managed-staging-instance",
      CREWFORGE_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: "managed-signing-key",
      CREWFORGE_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY: "managed-sealing-key",
      CREWFORGE_CLOUD_CONNECTOR_ENVIRONMENT: "staging",
      CREWFORGE_CLOUD_CONNECTOR_BASE_URL: "https://my-staging.crewforge.app",
      CREWFORGE_PUBLIC_URL: "https://managed-stack.example.test",
    };
    expect(crewforgeCloudConnectorEnrollmentStatus(managedEnv)).toEqual({
      configured: true,
      status: "active",
      brokerBaseUrl: "https://my-staging.crewforge.app",
      instanceId: "managed-staging-instance",
      environment: "staging",
      origins: ["https://managed-stack.example.test"],
    });
    expect(crewforgeCloudConnectorConfigFromEnv(managedEnv)).toMatchObject({
      baseUrl: "https://my-staging.crewforge.app",
      instanceId: "managed-staging-instance",
      environment: "staging",
      signPrivateKey: "managed-signing-key",
      sealPrivateKey: "managed-sealing-key",
    });
    expect(loadCrewforgeCloudConnectorIdentity()).toEqual(localIdentity);

    for (const omitted of [
      "CREWFORGE_CLOUD_CONNECTOR_INSTANCE_ID",
      "CREWFORGE_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY",
      "CREWFORGE_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY",
      "CREWFORGE_CLOUD_CONNECTOR_ENVIRONMENT",
    ] as const) {
      const partialManagedEnv: NodeJS.ProcessEnv = { ...managedEnv };
      delete partialManagedEnv[omitted];
      expect(crewforgeCloudConnectorEnrollmentStatus(partialManagedEnv)).toMatchObject({
        configured: false,
        status: "unverified",
        instanceId: null,
        environment: "staging",
      });
      expect(() => crewforgeCloudConnectorConfigFromEnv(partialManagedEnv)).toThrow(/incomplete/);
      expect(loadCrewforgeCloudConnectorIdentity()).toEqual(localIdentity);
    }

    expect(crewforgeCloudConnectorConfigFromEnv(productionEnv)).toMatchObject({
      baseUrl: localIdentity.brokerBaseUrl,
      instanceId: localIdentity.instanceId,
      environment: localIdentity.environment,
      signPrivateKey: localIdentity.signPrivateKey,
      sealPrivateKey: localIdentity.sealPrivateKey,
    });
  });

  it("rejects known Cloud broker and environment mismatches", () => {
    const managedIdentity = {
      CREWFORGE_CLOUD_CONNECTOR_INSTANCE_ID: "managed-instance",
      CREWFORGE_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: "managed-signing-key",
      CREWFORGE_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY: "managed-sealing-key",
    };
    const mismatches = [
      {
        ...managedIdentity,
        CREWFORGE_CLOUD_CONNECTOR_BASE_URL: "https://my.crewforge.app",
        CREWFORGE_CLOUD_CONNECTOR_ENVIRONMENT: "staging",
      },
      {
        ...managedIdentity,
        CREWFORGE_CLOUD_CONNECTOR_BASE_URL: "https://my-staging.crewforge.app",
        CREWFORGE_CLOUD_CONNECTOR_ENVIRONMENT: "production",
      },
    ];
    for (const env of mismatches) {
      expect(() => crewforgeCloudConnectorEnrollmentStatus(env)).toThrow(/do not match/);
      expect(() => crewforgeCloudConnectorConfigFromEnv(env)).toThrow(/do not match/);
    }
    expect(() => crewforgeCloudConnectorEnrollmentStatus({
      CREWFORGE_CLOUD_CONNECTOR_ENVIRONMENT: "staging",
    })).toThrow(/do not match/);
  });

  it("does not create or complete self-host enrollment with managed identity configuration", async () => {
    const origin = "https://private.example.test";
    const localEnv = {
      CREWFORGE_CLOUD_CONNECTOR_BASE_URL: "https://my-staging.crewforge.app",
      CREWFORGE_CLOUD_CONNECTOR_ENVIRONMENT: "staging",
    };
    const enrollmentRequest = vi.fn(async () => Response.json({
      enrollmentId: "enroll-local",
      verificationUrl: "https://my-staging.crewforge.app/connections/enroll?id=enroll-local",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }, { status: 201 }));
    await startCrewforgeCloudConnectorEnrollment({
      origin,
      env: localEnv,
      request: enrollmentRequest as typeof fetch,
    });
    const pendingIdentity = loadCrewforgeCloudConnectorIdentity()!;
    const managedEnv = {
      ...localEnv,
      CREWFORGE_CLOUD_CONNECTOR_INSTANCE_ID: "managed-staging-instance",
      CREWFORGE_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY: "managed-signing-key",
      CREWFORGE_CLOUD_CONNECTOR_SEAL_PRIVATE_KEY: "managed-sealing-key",
    };
    const managedRequest = vi.fn();

    await expect(startCrewforgeCloudConnectorEnrollment({
      origin,
      env: managedEnv,
      request: managedRequest as typeof fetch,
    })).rejects.toThrow(/unavailable with managed identity/);
    await expect(completeCrewforgeCloudConnectorEnrollment({
      enrollmentId: "enroll-local",
      approvalCode: "approval-code",
      state: pendingIdentity.pending!.returnState,
      env: managedEnv,
      request: managedRequest as typeof fetch,
    })).rejects.toThrow(/Invalid or expired/);
    expect(managedRequest).not.toHaveBeenCalled();
    expect(loadCrewforgeCloudConnectorIdentity()).toEqual(pendingIdentity);
  });

  it("does not treat legacy Crewforge ID keys as a Cloud enrollment", () => {
    expect(crewforgeCloudConnectorEnrollmentStatus({
      CREWFORGE_ID_CONNECTOR_INSTANCE_ID: "legacy-instance",
      CREWFORGE_ID_CONNECTOR_SIGN_PRIVATE_KEY: "legacy-signing-key",
      CREWFORGE_ID_CONNECTOR_SEAL_PRIVATE_KEY: "legacy-sealing-key",
      CREWFORGE_ID_CONNECTOR_ENVIRONMENT: "production",
      CREWFORGE_ID_CONNECTOR_BASE_URL: "https://id.crewforge.app",
    })).toMatchObject({
      configured: false,
      status: "not_configured",
      brokerBaseUrl: "https://my.crewforge.app",
      instanceId: null,
    });
  });
});
