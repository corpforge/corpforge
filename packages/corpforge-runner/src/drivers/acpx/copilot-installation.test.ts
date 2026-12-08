import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { verifyNativeAcpxInstallation } from "./installation-integrity.js";
import { COPILOT_CLOSURE_SHA256, verifyCopilotInstallation } from "./copilot-installation.js";
import { COPILOT_LAUNCH_ARGUMENTS } from "./copilot-profile.js";
import { QUALIFIED_ACPX_PROFILES } from "./qualified-profiles.js";
import { isSupportedAcpxProfileVersion } from "./profile-compatibility.js";

async function withCopilotTestPlatform<T>(arch: "x64" | "arm64", run: () => Promise<T>): Promise<T> {
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
  const archDescriptor = Object.getOwnPropertyDescriptor(process, "arch");
  if (!platformDescriptor || !archDescriptor) throw new Error("Missing process platform descriptors");
  try {
    Object.defineProperty(process, "platform", { ...platformDescriptor, value: "linux" });
    Object.defineProperty(process, "arch", { ...archDescriptor, value: arch });
    return await run();
  } finally {
    try { Object.defineProperty(process, "platform", platformDescriptor); }
    finally { Object.defineProperty(process, "arch", archDescriptor); }
  }
}

vi.mock("./installation-integrity.js", () => ({ verifyNativeAcpxInstallation: vi.fn() }));

describe("Copilot build-owned installation", () => {
  it("decodes earlier profiles but admits only the exact current one", async () => {
    const current = QUALIFIED_ACPX_PROFILES.copilot.agentProfileVersion;
    expect(QUALIFIED_ACPX_PROFILES.copilot.qualificationStatus).toBeUndefined();
    for (let prior = 1; prior < current; prior += 1) {
      expect(isSupportedAcpxProfileVersion("copilot", prior)).toBe(true);
      await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot, agentProfileVersion: prior } as never)).rejects.toThrow("exact pinned");
    }
  });
  it("preserves profile 89 while binding generated contract fields in profile 90", async () => {
    const bytes = readFileSync(new URL("../../../test/fixtures/copilot-profile-v89-cursor-cloud-qualification-historical-identity.json", import.meta.url));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe("ffe8c175cd7b3d8a618aa93559d8f46c4b028f2b8602186d6253efbbb1d3c0ef");
    const prior = JSON.parse(bytes.toString("utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v90-cursor-cloud-qualification-historical-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "nativeRuntimeContextFieldsSourceSha256", "nativeRuntimeContextSourceSha256", "permissionClassifierSourceSha256", "profileCompatibilitySourceSha256", "semanticSidecarSourceSha256",
    ]);
    expect(isSupportedAcpxProfileVersion("copilot", 89)).toBe(true);
    await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
      agentProfileVersion: 89, commandDigest: prior.commandDigest })).rejects.toThrow("exact pinned");
  });

  it("preserves profile 88 while binding run attachment activity in profile 89", async () => {
    const bytes = readFileSync(new URL("../../../test/fixtures/copilot-profile-v88-cursor-cloud-qualification-historical-identity.json", import.meta.url));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe("ecc95c7da634c38d85ac1b049b7f6cdc6d35936d02ef69416f76351b42bc8772");
    const prior = JSON.parse(bytes.toString("utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v89-cursor-cloud-qualification-historical-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "harnessSessionSourceSha256", "profileCompatibilitySourceSha256", "runtimeRequestBridgeSourceSha256", "runtimeRequestFacadeSourceSha256",
    ]);
    expect(isSupportedAcpxProfileVersion("copilot", 88)).toBe(true);
    await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
      agentProfileVersion: 88, commandDigest: prior.commandDigest })).rejects.toThrow("exact pinned");
  });

  it("preserves profile 87 while binding merged operation timing in profile 88", async () => {
    const bytes = readFileSync(new URL("../../../test/fixtures/copilot-profile-v87-cursor-cloud-qualification-historical-identity.json", import.meta.url));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe("ba1160025f0ca4cc5d9043ed8739ae2ce6987e4162be9368b5aa069363949adf");
    const prior = JSON.parse(bytes.toString("utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v88-cursor-cloud-qualification-historical-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "profileCompatibilitySourceSha256", "runtimeRequestBridgeSourceSha256", "semanticSidecarSourceSha256",
    ]);
    expect(isSupportedAcpxProfileVersion("copilot", 87)).toBe(true);
    await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
      agentProfileVersion: 87, commandDigest: prior.commandDigest })).rejects.toThrow("exact pinned");
  });

  it("preserves profile 86 while binding rejected native completion in profile 87", async () => {
    const bytes = readFileSync(new URL("../../../test/fixtures/copilot-profile-v86-cursor-cloud-qualification-historical-identity.json", import.meta.url));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe("f99fe8f2ca169718938591d257036c05057a7f3d1799ec4e8be3862eb45b6f61");
    const prior = JSON.parse(bytes.toString("utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v87-cursor-cloud-qualification-historical-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "nativeSessionRuntimeSourceSha256", "profileCompatibilitySourceSha256",
    ]);
    expect(isSupportedAcpxProfileVersion("copilot", 86)).toBe(true);
    await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
      agentProfileVersion: 86, commandDigest: prior.commandDigest })).rejects.toThrow("exact pinned");
  });

  it("preserves published v65 while binding retained-maintenance waits in v66", async () => {
    const priorBytes = readFileSync(new URL("../../../test/fixtures/copilot-profile-v65-identity.json", import.meta.url));
    expect(createHash("sha256").update(priorBytes).digest("hex")).toBe("d6bf3bbdbf318755aba0f9db4341d7355f48485c33521ea9ca92bb3994f6070d");
    const prior = JSON.parse(priorBytes.toString("utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v66-sleep-maintenance-historical-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "profileCompatibilitySourceSha256", "runtimeRequestBridgeSourceSha256",
    ]);
    expect(Object.keys(current.declaration).sort()).toEqual(Object.keys(prior.declaration).sort());
    expect(isSupportedAcpxProfileVersion("copilot", 65)).toBe(true);
    await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
      agentProfileVersion: 65, commandDigest: prior.commandDigest })).rejects.toThrow("exact pinned");
  });

  it("preserves the historical sleep-maintenance v64 identity", async () => {
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v64-sleep-maintenance-historical-identity.json", import.meta.url), "utf8"));
    for (const [name, checksum, changed] of [
      ["copilot-profile-v63-identity.json", "f01fb5a17fa58069f0105238d0bbd774278e1337184e11e9c9c0be0a1bc299e5", ["agentProfileVersion", "profileCompatibilitySourceSha256", "runtimeRequestBridgeSourceSha256"]],
      ["copilot-profile-v62-sleep-maintenance-historical-identity.json", "dba4d5b650e730612f8b22f9a92ef320a7144f999022c41e173db832e2686b40", ["agentProfileVersion", "profileCompatibilitySourceSha256", "runtimeRequestBridgeSourceSha256", "semanticCompletionContractSourceSha256", "semanticContinuationSourceSha256"]],
    ] as const) {
      const bytes = readFileSync(new URL(`../../../test/fixtures/${name}`, import.meta.url));
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(checksum);
      const prior = JSON.parse(bytes.toString("utf8"));
      expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual(changed);
      expect(Object.keys(current.declaration).sort()).toEqual(Object.keys(prior.declaration).sort());
      const sorted = Object.fromEntries(Object.entries(prior.declaration).sort(([a], [b]) => a.localeCompare(b)));
      expect(`sha256:${createHash("sha256").update(JSON.stringify(sorted)).digest("hex")}`).toBe(prior.commandDigest);
      expect(isSupportedAcpxProfileVersion("copilot", prior.declaration.agentProfileVersion)).toBe(true);
      await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
        agentProfileVersion: prior.declaration.agentProfileVersion, commandDigest: prior.commandDigest })).rejects.toThrow("exact pinned");
    }
  });

  it("preserves profile 78 while binding retained-session waits in profile 79", async () => {
    const bytes = readFileSync(new URL("../../../test/fixtures/copilot-profile-v78-identity.json", import.meta.url));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe("3c9eb3414d4b269903ef365bcf5be334b224036a7c26d9625efc7af93699d059");
    const prior = JSON.parse(bytes.toString("utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v79-sleep-maintenance-historical-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "profileCompatibilitySourceSha256", "runtimeRequestBridgeSourceSha256",
    ]);
    expect(Object.keys(current.declaration).sort()).toEqual(Object.keys(prior.declaration).sort());
    expect(isSupportedAcpxProfileVersion("copilot", 78)).toBe(true);
    await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
      agentProfileVersion: 78, commandDigest: prior.commandDigest })).rejects.toThrow("exact pinned");
  });


  it("preserves published profile 79 while binding retained cleanup in profile 80", async () => {
    const bytes = readFileSync(new URL("../../../test/fixtures/copilot-profile-v79-identity.json", import.meta.url));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe("5d630b9873f7ab9a47aeccbcceb2e6601012cf6e394ec04996f109ac88261c02");
    const prior = JSON.parse(bytes.toString("utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v80-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "profileCompatibilitySourceSha256", "runtimeRequestBridgeSourceSha256",
    ]);
    expect(Object.keys(current.declaration).sort()).toEqual(Object.keys(prior.declaration).sort());
    expect(isSupportedAcpxProfileVersion("copilot", 79)).toBe(true);
    await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
      agentProfileVersion: 79, commandDigest: prior.commandDigest })).rejects.toThrow("exact pinned");
  });

  it("retains the published profile 75 fixture while advancing the event contract", async () => {
    const bytes = readFileSync(new URL("../../../test/fixtures/copilot-profile-v75-identity.json", import.meta.url));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe("da65d481bf2e3a19c3864ce12805992998bfac26ecf4fb142628ef9117eafa3d");
    expect(isSupportedAcpxProfileVersion("copilot", 75)).toBe(true);
    const prior = JSON.parse(bytes.toString("utf8"));
    await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
      agentProfileVersion: 75, commandDigest: prior.commandDigest })).rejects.toThrow("exact pinned");
  });

  it("preserves v70 while binding historical Grok recovery decoding in v71", async () => {
    const bytes = readFileSync(new URL("../../../test/fixtures/copilot-profile-v70-identity.json", import.meta.url));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe("1a7bb8f437e5d9ee860b9d940b9aaded48fd5f552beb489af3b1e24b94f804e3");
    const prior = JSON.parse(bytes.toString("utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v71-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort())
      .toEqual(["agentProfileVersion", "profileCompatibilitySourceSha256"]);
    expect(isSupportedAcpxProfileVersion("copilot", 70)).toBe(true);
    await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
      agentProfileVersion: 70, commandDigest: prior.commandDigest })).rejects.toThrow("exact pinned");
  });

  it("preserves v69 while binding closed startup diagnostics in v70", async () => {
    const bytes = readFileSync(new URL("../../../test/fixtures/copilot-profile-v69-identity.json", import.meta.url));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe("65e7b3cbbb14b962129a60a2300af173cb3a8f7652a90bd36e9c4a4b8a417458");
    const prior = JSON.parse(bytes.toString("utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v70-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "admissionDiagnosticsSourceSha256", "agentProfileVersion", "grokAdmissionSourceSha256",
      "profileCompatibilitySourceSha256", "runtimeHostSourceSha256", "sidecarErrorSourceSha256",
    ]);
    for (const [name, field] of [["admission-diagnostics.ts", "admissionDiagnosticsSourceSha256"], ["grok-effort.ts", "grokAdmissionSourceSha256"]]) {
      expect(current.declaration[field]).toBe(createHash("sha256").update(readFileSync(new URL(name!, import.meta.url))).digest("hex"));
    }
    expect(isSupportedAcpxProfileVersion("copilot", 69)).toBe(true);
    await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
      agentProfileVersion: 69, commandDigest: prior.commandDigest })).rejects.toThrow("exact pinned");
  });

  it("preserves published and candidate history while binding native Grok admission in v69", async () => {
    const published = readFileSync(new URL("../../../test/fixtures/copilot-profile-v68-identity.json", import.meta.url));
    const candidate = readFileSync(new URL("../../../test/fixtures/copilot-profile-v67-grok-native-effort-candidate-historical-identity.json", import.meta.url));
    expect(createHash("sha256").update(published).digest("hex")).toBe("921f6186439e3e1db093a0535ce0b61ae130ee71ee0e4fbb77f83062033d0e1d");
    expect(createHash("sha256").update(candidate).digest("hex")).toBe("afff30f5c2c8457267bf1f0ba28aab6a66f3c973c8fec38a047d69a635a4495f");
    const prior = JSON.parse(published.toString("utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v69-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "profileCompatibilitySourceSha256", "runtimeAdapterSourceSha256",
    ]);
    expect(Object.keys(current.declaration).sort()).toEqual(Object.keys(prior.declaration).sort());
    for (const history of [prior, JSON.parse(candidate.toString("utf8"))]) {
      expect(isSupportedAcpxProfileVersion("copilot", history.declaration.agentProfileVersion)).toBe(true);
      await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
        agentProfileVersion: history.declaration.agentProfileVersion, commandDigest: history.commandDigest })).rejects.toThrow("exact pinned");
    }
  });

  it("preserves both lineages while binding the merged implementation in v68", async () => {
    const published = readFileSync(new URL("../../../test/fixtures/copilot-profile-v66-identity.json", import.meta.url));
    const candidate = readFileSync(new URL("../../../test/fixtures/copilot-profile-v67-identity.json", import.meta.url));
    expect(createHash("sha256").update(published).digest("hex")).toBe("da53c5d0dd6a44550d758d1549e641ffde4df6401339e276c0784134383d7fe9");
    expect(createHash("sha256").update(candidate).digest("hex")).toBe("d22747e1f75b2f8308b1ca2a5cd770d66e5edfeccb257f0fe08911d1d0fa3b77");
    const prior = JSON.parse(published.toString("utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v68-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "profileCompatibilitySourceSha256", "providerLaunchSourceSha256", "runtimeRequestBridgeSourceSha256",
    ]);
    for (const history of [prior, JSON.parse(candidate.toString("utf8"))]) {
      expect(isSupportedAcpxProfileVersion("copilot", history.declaration.agentProfileVersion)).toBe(true);
      await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
        agentProfileVersion: history.declaration.agentProfileVersion, commandDigest: history.commandDigest })).rejects.toThrow("exact pinned");
    }
  });

  it("preserves published v65 while binding hot-upgrade adoption in v67", async () => {
    const bytes = readFileSync(new URL("../../../test/fixtures/copilot-profile-v65-identity.json", import.meta.url));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe("d6bf3bbdbf318755aba0f9db4341d7355f48485c33521ea9ca92bb3994f6070d");
    const prior = JSON.parse(bytes.toString("utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v67-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "profileCompatibilitySourceSha256", "providerLaunchSourceSha256", "runtimeRequestBridgeSourceSha256",
    ]);
    expect(Object.keys(current.declaration).sort()).toEqual(Object.keys(prior.declaration).sort());
    expect(isSupportedAcpxProfileVersion("copilot", 65)).toBe(true);
    await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
      agentProfileVersion: 65, commandDigest: prior.commandDigest })).rejects.toThrow("exact pinned");
  });

  it("retains candidate v66 identity when completion recovery changes in v67", async () => {
    const bytes = readFileSync(new URL("../../../test/fixtures/copilot-profile-v66-hot-upgrade-candidate-historical-identity.json", import.meta.url));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe("97f290a0bb8d1aac3814922dd466127318898120bc79f3568347244b328f6e57");
    const prior = JSON.parse(bytes.toString("utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v67-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "profileCompatibilitySourceSha256", "runtimeRequestBridgeSourceSha256",
    ]);
    expect(isSupportedAcpxProfileVersion("copilot", 66)).toBe(true);
    await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
      agentProfileVersion: 66, commandDigest: prior.commandDigest })).rejects.toThrow("exact pinned");
  });

  it("retains the hot-upgrade v59 development identity without replacing published history", async () => {
    const bytes = readFileSync(new URL("../../../test/fixtures/copilot-profile-v59-hot-upgrade-candidate-historical-identity.json", import.meta.url));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe("fcde386ca1b21821ed668656fafbe20083dee3d9209b79069234710b58527d0b");
    const prior = JSON.parse(bytes.toString("utf8"));
    const sorted = Object.fromEntries(Object.entries(prior.declaration).sort(([a], [b]) => a.localeCompare(b)));
    expect(`sha256:${createHash("sha256").update(JSON.stringify(sorted)).digest("hex")}`).toBe(prior.commandDigest);
    expect(isSupportedAcpxProfileVersion("copilot", 59)).toBe(true);
    await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
      agentProfileVersion: 59, commandDigest: prior.commandDigest })).rejects.toThrow("exact pinned");
  });

  it("retains v65 history while binding the shared native Grok effort transport in v66", async () => {
    const prior = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v65-identity.json", import.meta.url), "utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v66-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "harnessSessionContractSourceSha256", "nativeBackendSourceSha256", "nativeExecutionSourceSha256",
      "nativeInstructionsSourceSha256", "profileCompatibilitySourceSha256", "providerLaunchSourceSha256", "runtimeAdapterSourceSha256",
      "runtimeHostSourceSha256", "runtimeRequestBridgeSourceSha256", "runtimeSandboxSourceSha256", "semanticDirectDriverSourceSha256", "semanticSchemaBundleSourceSha256",
      "semanticSidecarProtocolSourceSha256", "semanticSidecarSourceSha256",
    ]);
    expect(isSupportedAcpxProfileVersion("copilot", 65)).toBe(true);
    await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
      agentProfileVersion: 65, commandDigest: prior.commandDigest })).rejects.toThrow("exact pinned");
  });

  it("preserves published v64 while binding exhausted reconnect cancellation in v65", async () => {
    const priorBytes = readFileSync(new URL("../../../test/fixtures/copilot-profile-v64-identity.json", import.meta.url));
    expect(createHash("sha256").update(priorBytes).digest("hex")).toBe("98d84f98db166f1325403835616c338fd05b0d9cfa2b4a556e333d014ad4fe44");
    const prior = JSON.parse(priorBytes.toString("utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v65-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "profileCompatibilitySourceSha256", "runtimeRequestBridgeSourceSha256",
    ]);
    expect(Object.keys(current.declaration).sort()).toEqual(Object.keys(prior.declaration).sort());
    expect(isSupportedAcpxProfileVersion("copilot", 64)).toBe(true);
    await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
      agentProfileVersion: 64, commandDigest: prior.commandDigest })).rejects.toThrow("exact pinned");
  });

  it("preserves the published startup cancellation candidate as historical v63 evidence", async () => {
    const bytes = readFileSync(new URL("../../../test/fixtures/copilot-profile-v63-reconnect-candidate-historical-identity.json", import.meta.url));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe("d44775799de796129e5927cffd7edd56ba3b6d2bac3386cc411134f2bbfe0405");
    const candidate = JSON.parse(bytes.toString("utf8"));
    const prior = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v62-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(candidate.declaration).filter(key => candidate.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "profileCompatibilitySourceSha256", "runtimeRequestBridgeSourceSha256",
    ]);
    const sorted = Object.fromEntries(Object.entries(candidate.declaration).sort(([a], [b]) => a.localeCompare(b)));
    expect(`sha256:${createHash("sha256").update(JSON.stringify(sorted)).digest("hex")}`).toBe(candidate.commandDigest);
    expect(isSupportedAcpxProfileVersion("copilot", 63)).toBe(true);
    await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
      agentProfileVersion: 63, commandDigest: candidate.commandDigest })).rejects.toThrow("exact pinned");
  });

  it("preserves published v63 while binding delegated connection guidance in v64", async () => {
    const priorBytes = readFileSync(new URL("../../../test/fixtures/copilot-profile-v63-identity.json", import.meta.url));
    expect(createHash("sha256").update(priorBytes).digest("hex")).toBe("f01fb5a17fa58069f0105238d0bbd774278e1337184e11e9c9c0be0a1bc299e5");
    const prior = JSON.parse(priorBytes.toString("utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v64-identity.json", import.meta.url), "utf8"));
    expect(prior.commandDigest).toBe("sha256:1412842a36a7211d84b6b98a3d1f69e3388bc4814e5825da890a774ae0e3460e");
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "nativeRuntimePromptsSourceSha256", "profileCompatibilitySourceSha256",
    ]);
    expect(Object.keys(current.declaration).sort()).toEqual(Object.keys(prior.declaration).sort());
    expect(isSupportedAcpxProfileVersion("copilot", 63)).toBe(true);
    await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
      agentProfileVersion: 63, commandDigest: prior.commandDigest })).rejects.toThrow("exact pinned");
  });

  it("preserves both published v62 identities while binding their merged source in v63", async () => {
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v63-identity.json", import.meta.url), "utf8"));
    for (const [name, checksum, changed] of [
      ["copilot-profile-v62-identity.json", "83d5aabf7d146435248c68ad686f660270de308baee78840b054d83cc7288b6a", ["agentProfileVersion", "profileCompatibilitySourceSha256", "semanticCompletionContractSourceSha256", "semanticContinuationSourceSha256"]],
      ["copilot-profile-v62-candidate-historical-identity.json", "fd0aca41f81c91028e61dc0294dac8c1953c689f62ce781ed9623f3841fa38ce", ["agentProfileVersion", "profileCompatibilitySourceSha256", "runtimeRequestBridgeSourceSha256"]],
    ] as const) {
      const bytes = readFileSync(new URL(`../../../test/fixtures/${name}`, import.meta.url));
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(checksum);
      const prior = JSON.parse(bytes.toString("utf8"));
      expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual(changed);
      expect(Object.keys(current.declaration).sort()).toEqual(Object.keys(prior.declaration).sort());
      const sorted = Object.fromEntries(Object.entries(prior.declaration).sort(([a], [b]) => a.localeCompare(b)));
      expect(`sha256:${createHash("sha256").update(JSON.stringify(sorted)).digest("hex")}`).toBe(prior.commandDigest);
      expect(isSupportedAcpxProfileVersion("copilot", 62)).toBe(true);
      await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
        agentProfileVersion: 62, commandDigest: prior.commandDigest })).rejects.toThrow("exact pinned");
    }
  });

  it("preserves v61 while binding uncertain process checks and controller retirement in v62", async () => {
    const priorBytes = readFileSync(new URL("../../../test/fixtures/copilot-profile-v61-identity.json", import.meta.url));
    expect(createHash("sha256").update(priorBytes).digest("hex")).toBe("149465a5c46b30fd2a37997af0dacca69f29de9b67a8d0ad2f77a4a355a86e4a");
    const prior = JSON.parse(priorBytes.toString("utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v62-identity.json", import.meta.url), "utf8"));
    expect(prior.commandDigest).toBe("sha256:956276ebee59f880249fa6955adc224af9ca7b6a9da59bcc5da4a8667550c5b3");
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "profileCompatibilitySourceSha256", "runtimeRequestBridgeSourceSha256",
    ]);
    expect(Object.keys(current.declaration).sort()).toEqual(Object.keys(prior.declaration).sort());
    expect(isSupportedAcpxProfileVersion("copilot", 61)).toBe(true);
    await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
      agentProfileVersion: 61, commandDigest: prior.commandDigest })).rejects.toThrow("exact pinned");
  });

  it("preserves v60 while binding controller journal retirement in v61", async () => {
    const priorBytes = readFileSync(new URL("../../../test/fixtures/copilot-profile-v60-identity.json", import.meta.url));
    expect(createHash("sha256").update(priorBytes).digest("hex")).toBe("128623dd6540b7b904d8f1de701d57d5c8c2e407df9265895c531792b780dd5d");
    const prior = JSON.parse(priorBytes.toString("utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v61-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "profileCompatibilitySourceSha256", "runtimeRequestBridgeSourceSha256",
    ]);
    expect(Object.keys(current.declaration).sort()).toEqual(Object.keys(prior.declaration).sort());
    expect(isSupportedAcpxProfileVersion("copilot", 60)).toBe(true);
    expect(current.commandDigest).not.toBe(prior.commandDigest);
    await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
      agentProfileVersion: 60, commandDigest: prior.commandDigest })).rejects.toThrow("exact pinned");
  });

  it("preserves v59 while binding the Codex-only hosted search restriction in v60", async () => {
    const priorBytes = readFileSync(new URL("../../../test/fixtures/copilot-profile-v59-identity.json", import.meta.url));
    expect(createHash("sha256").update(priorBytes).digest("hex")).toBe("dce49af36a1418502530f5aeb989398bc0e725d210b7d0c3ce68033f4677319f");
    const prior = JSON.parse(priorBytes.toString("utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v60-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "nativeBackendSourceSha256", "nativeExecutionSourceSha256", "profileCompatibilitySourceSha256", "providerLaunchSourceSha256", "runtimeRequestBridgeSourceSha256",
    ]);
    expect(Object.keys(current.declaration).sort()).toEqual(Object.keys(prior.declaration).sort());
    expect(isSupportedAcpxProfileVersion("copilot", 59)).toBe(true);
    expect(current.commandDigest).not.toBe(prior.commandDigest);
    await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
      agentProfileVersion: 59, commandDigest: prior.commandDigest })).rejects.toThrow("exact pinned");
  });

  it("preserves v58 while binding the separate remote process reconnect policy in v59", () => {
    const prior = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v58-identity.json", import.meta.url), "utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v59-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "credentialBindingSourceSha256", "nativeInstructionsSourceSha256", "nativeSessionRuntimeSourceSha256", "profileCompatibilitySourceSha256", "runtimeRequestBridgeSourceSha256", "semanticBridgeSourceSha256", "semanticSidecarSourceSha256", "transportContractSourceSha256",
    ]);
    expect(isSupportedAcpxProfileVersion("copilot", 58)).toBe(true);
    expect(current.commandDigest).not.toBe(prior.commandDigest);
  });

  it("preserves v57 while binding the shared Pi setup and launch repairs in v58", () => {
    const prior = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v57-identity.json", import.meta.url), "utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v58-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "guardedInstallationSourceSha256", "nativeBackendSourceSha256", "profileCompatibilitySourceSha256", "profileInstallationSourceSha256", "providerLaunchSourceSha256", "runtimeHostSourceSha256", "runtimeRequestBridgeSourceSha256", "semanticBridgeSourceSha256", "semanticSidecarSourceSha256",
    ]);
    expect(isSupportedAcpxProfileVersion("copilot", 57)).toBe(true);
    expect(current.commandDigest).not.toBe(prior.commandDigest);
  });

  it("preserves v56 while binding the extracted core prompts in v57", () => {
    const prior = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v56-identity.json", import.meta.url), "utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v57-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "nativeRuntimeContextSourceSha256", "nativeRuntimePromptsSourceSha256", "profileCompatibilitySourceSha256",
    ]);
    expect(isSupportedAcpxProfileVersion("copilot", 56)).toBe(true);
    expect(current.commandDigest).not.toBe(prior.commandDigest);
  });

  it("preserves v55 while binding reusable case workflow guidance in v56", () => {
    const prior = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v55-identity.json", import.meta.url), "utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v56-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "nativeRuntimeContextSourceSha256", "profileCompatibilitySourceSha256",
    ]);
    expect(isSupportedAcpxProfileVersion("copilot", 55)).toBe(true);
    expect(current.commandDigest).not.toBe(prior.commandDigest);
  });

  it("preserves v54 while binding current workspace continuation revalidation in v55", () => {
    const prior = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v54-identity.json", import.meta.url), "utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v55-identity.json", import.meta.url), "utf8"));
    expect(prior.commandDigest).toBe("sha256:171d865b9b6ff2eda3926dc957caf2993cd7e1fa1b4359e8b60b83f589bd67fa");
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "profileCompatibilitySourceSha256", "runtimeRequestBridgeSourceSha256",
      "semanticCompletionContractSourceSha256", "semanticContinuationSourceSha256",
    ]);
    expect(isSupportedAcpxProfileVersion("copilot", 54)).toBe(true);
    expect(current.commandDigest).not.toBe(prior.commandDigest);
  });

  it("preserves v53 while binding repository setup completion guidance in v54", () => {
    const prior = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v53-identity.json", import.meta.url), "utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v54-identity.json", import.meta.url), "utf8"));
    expect(prior.commandDigest).toBe("sha256:6441ff7f3fc664064bff9e7ae80252ddec7a39236f9a4b9d402785eb8b03b2c9");
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "profileCompatibilitySourceSha256", "semanticCompletionContractSourceSha256",
    ]);
    expect(isSupportedAcpxProfileVersion("copilot", 53)).toBe(true);
    expect(current.commandDigest).not.toBe(prior.commandDigest);
  });

  it("preserves v52 while binding the workspace continuation source in v53", () => {
    const prior = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v52-identity.json", import.meta.url), "utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v53-identity.json", import.meta.url), "utf8"));
    expect(prior.commandDigest).toBe("sha256:3614db52d3ddcbc0153c79361a0db2c4324249475d3be490f152b64f916bdd53");
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "profileCompatibilitySourceSha256", "semanticContinuationSourceSha256",
    ]);
    expect(isSupportedAcpxProfileVersion("copilot", 52)).toBe(true);
    expect(current.commandDigest).not.toBe(prior.commandDigest);
  });

  it("preserves v51 when the setup transport contract changes", () => {
    const prior = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v51-identity.json", import.meta.url), "utf8"));
    expect(prior.commandDigest).toBe("sha256:8c1cddce201eb0e3f2792cc5a8c79edf36b0ce823e728255c1897f95c74a3866");
    expect(isSupportedAcpxProfileVersion("copilot", 51)).toBe(true);
    expect(QUALIFIED_ACPX_PROFILES.copilot.commandDigest).not.toBe(prior.commandDigest);
  });

  it("preserves v49 while binding the extracted provider launch builder", () => {
    const prior = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v49-identity.json", import.meta.url), "utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v50-identity.json", import.meta.url), "utf8"));
    expect(prior.commandDigest).toBe("sha256:37a8f6a540a7417bb12becbf283158df8cca925c5136ecc0db14597441fff702");
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "profileCompatibilitySourceSha256", "providerLaunchSourceSha256", "runtimeRequestBridgeSourceSha256",
    ]);
    expect(isSupportedAcpxProfileVersion("copilot", 49)).toBe(true);
  });

  it("preserves qualified v48 while binding completion-proposal recovery in v49", async () => {
    const prior = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v48-identity.json", import.meta.url), "utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v49-identity.json", import.meta.url), "utf8"));
    expect(prior.commandDigest).toBe("sha256:49171cb881c43270e101a790a109752642870daedc38cd6e91aef08fd7aab038");
    const sortedPrior = Object.fromEntries(Object.entries(prior.declaration).sort(([a], [b]) => a.localeCompare(b)));
    expect(`sha256:${createHash("sha256").update(JSON.stringify(sortedPrior)).digest("hex")}`).toBe(prior.commandDigest);
    expect(Object.keys(current.declaration).sort()).toEqual(Object.keys(prior.declaration).sort());
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "nativeSessionRuntimeSourceSha256", "profileCompatibilitySourceSha256",
    ]);
    expect(isSupportedAcpxProfileVersion("copilot", 48)).toBe(true);
    vi.mocked(verifyNativeAcpxInstallation).mockClear();
    await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
      agentProfileVersion: 48, commandDigest: prior.commandDigest })).rejects.toThrow("exact pinned");
    expect(verifyNativeAcpxInstallation).not.toHaveBeenCalled();
  });

  it("preserves qualified v47 while binding the additive case contracts in v48", async () => {
    const prior = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v47-identity.json", import.meta.url), "utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v48-identity.json", import.meta.url), "utf8"));
    expect(prior.commandDigest).toBe("sha256:55044aa235e88b3fe36ec8a556ee1e3382590870aab907e4462ef7d64af49cea");
    const sortedPrior = Object.fromEntries(Object.entries(prior.declaration).sort(([a], [b]) => a.localeCompare(b)));
    expect(`sha256:${createHash("sha256").update(JSON.stringify(sortedPrior)).digest("hex")}`).toBe(prior.commandDigest);
    expect(Object.keys(current.declaration).sort()).toEqual(Object.keys(prior.declaration).sort());
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "nativeRuntimeContextSourceSha256", "profileCompatibilitySourceSha256",
      "semanticCompletionContractSourceSha256", "semanticSchemaBundleSourceSha256", "semanticValidatorsSourceSha256",
    ]);
    expect(isSupportedAcpxProfileVersion("copilot", 47)).toBe(true);
    vi.mocked(verifyNativeAcpxInstallation).mockClear();
    await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
      agentProfileVersion: 47, commandDigest: prior.commandDigest })).rejects.toThrow("exact pinned");
    expect(verifyNativeAcpxInstallation).not.toHaveBeenCalled();
  });

  it("preserves v12 history and changes only the version and four shared source bindings", () => {
    const prior = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v12-identity.json", import.meta.url), "utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v13-identity.json", import.meta.url), "utf8"));
    const changed = Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort();
    expect(changed).toEqual(["agentProfileVersion", "semanticDirectDriverSourceSha256", "semanticSchemaBundleSourceSha256", "semanticSidecarProtocolSourceSha256", "semanticSidecarSourceSha256"]);
    expect(Object.keys(current.declaration).sort()).toEqual(Object.keys(prior.declaration).sort());
    expect(prior.declaration.agentProfileVersion).toBe(12);
    expect(current.declaration.agentProfileVersion).toBe(13);
    const sortedPrior = Object.fromEntries(Object.entries(prior.declaration).sort(([a], [b]) => a.localeCompare(b)));
    expect(`sha256:${createHash("sha256").update(JSON.stringify(sortedPrior)).digest("hex")}`).toBe(prior.commandDigest);
    expect(current.commandDigest).not.toBe(prior.commandDigest);
  });

  it("preserves v13 history while binding the shared live request snapshot", () => {
    const prior = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v13-identity.json", import.meta.url), "utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v14-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual(["agentProfileVersion", "semanticSidecarSourceSha256"]);
  });

  it("preserves v14 history while binding the corrected outbound ACPX delivery", () => {
    const prior = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v14-identity.json", import.meta.url), "utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v15-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual(["acpxPatchSha256", "agentProfileVersion"]);
  });

  it("preserves v17 history while binding the shared Grok descriptor schema", () => {
    const prior = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v17-identity.json", import.meta.url), "utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v18-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual(["agentProfileVersion", "semanticSchemaBundleSourceSha256"]);
    expect(Object.keys(current.declaration).sort()).toEqual(Object.keys(prior.declaration).sort());
    expect(current.commandDigest).not.toBe(prior.commandDigest);
  });

  it("preserves the historical Muse v18 declaration without granting current launch", async () => {
    const prior = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v17-identity.json", import.meta.url), "utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v18-muse-historical-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "semanticSchemaBundleSourceSha256", "semanticValidatorsSourceSha256",
    ]);
    expect(Object.keys(current.declaration).sort()).toEqual(Object.keys(prior.declaration).sort());
    expect(prior.declaration.agentProfileVersion).toBe(17);
    const sortedPrior = Object.fromEntries(Object.entries(prior.declaration).sort(([a], [b]) => a.localeCompare(b)));
    expect(`sha256:${createHash("sha256").update(JSON.stringify(sortedPrior)).digest("hex")}`).toBe(prior.commandDigest);
    expect(current.commandDigest).not.toBe(prior.commandDigest);
    vi.mocked(verifyNativeAcpxInstallation).mockClear();
    for (const override of [
      { commandDigest: prior.commandDigest },
      { agentProfileVersion: prior.declaration.agentProfileVersion },
      { commandDigest: prior.commandDigest, agentProfileVersion: prior.declaration.agentProfileVersion },
    ]) {
      await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot, ...override })).rejects.toThrow("exact pinned");
    }
    expect(verifyNativeAcpxInstallation).not.toHaveBeenCalled();
  });

  it("preserves the historical combined external-provider v19 declaration without granting current launch", async () => {
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v19-muse-historical-identity.json", import.meta.url), "utf8"));
    expect(current.declaration.agentProfileVersion).toBe(19);
    expect(isSupportedAcpxProfileVersion("copilot", 18)).toBe(true);
    vi.mocked(verifyNativeAcpxInstallation).mockClear();
    for (const [name, changed] of [
      ["copilot-profile-v18-identity.json", ["agentProfileVersion", "semanticSchemaBundleSourceSha256", "semanticValidatorsSourceSha256"]],
      ["copilot-profile-v18-muse-historical-identity.json", ["agentProfileVersion", "semanticSchemaBundleSourceSha256"]],
    ] as const) {
      const prior = JSON.parse(readFileSync(new URL(`../../../test/fixtures/${name}`, import.meta.url), "utf8"));
      expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual(changed);
      expect(Object.keys(current.declaration).sort()).toEqual(Object.keys(prior.declaration).sort());
      expect(current.commandDigest).not.toBe(prior.commandDigest);
      for (const override of [
        { commandDigest: prior.commandDigest },
        { agentProfileVersion: prior.declaration.agentProfileVersion },
        { commandDigest: prior.commandDigest, agentProfileVersion: prior.declaration.agentProfileVersion },
      ]) {
        await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot, ...override })).rejects.toThrow("exact pinned");
      }
    }
    expect(verifyNativeAcpxInstallation).not.toHaveBeenCalled();
  });

  it("preserves v18 history while binding the credential update protocol sources", () => {
    const prior = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v18-identity.json", import.meta.url), "utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v19-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort())
      .toEqual(["agentProfileVersion", "semanticSchemaBundleSourceSha256", "semanticValidationSourceSha256", "semanticValidatorsSourceSha256"]);
    expect(Object.keys(current.declaration).sort()).toEqual(Object.keys(prior.declaration).sort());
    expect(current.commandDigest).not.toBe(prior.commandDigest);
  });
  it("binds both immutable v19 histories in a new combined v20 declaration", async () => {
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v20-identity.json", import.meta.url), "utf8"));
    expect(current.declaration.agentProfileVersion).toBe(20);
    expect(isSupportedAcpxProfileVersion("copilot", 19)).toBe(true);
    vi.mocked(verifyNativeAcpxInstallation).mockClear();
    for (const [name, changed] of [
      ["copilot-profile-v19-identity.json", ["agentProfileVersion", "semanticSchemaBundleSourceSha256", "semanticValidatorsSourceSha256"]],
      ["copilot-profile-v19-muse-historical-identity.json", ["agentProfileVersion", "semanticSchemaBundleSourceSha256", "semanticValidationSourceSha256", "semanticValidatorsSourceSha256"]],
    ] as const) {
      const prior = JSON.parse(readFileSync(new URL(`../../../test/fixtures/${name}`, import.meta.url), "utf8"));
      expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual(changed);
      expect(Object.keys(current.declaration).sort()).toEqual(Object.keys(prior.declaration).sort());
      const sortedPrior = Object.fromEntries(Object.entries(prior.declaration).sort(([a], [b]) => a.localeCompare(b)));
      expect(`sha256:${createHash("sha256").update(JSON.stringify(sortedPrior)).digest("hex")}`).toBe(prior.commandDigest);
      expect(current.commandDigest).not.toBe(prior.commandDigest);
      for (const override of [
        { commandDigest: prior.commandDigest },
        { agentProfileVersion: prior.declaration.agentProfileVersion },
        { commandDigest: prior.commandDigest, agentProfileVersion: prior.declaration.agentProfileVersion },
      ]) {
        await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot, ...override })).rejects.toThrow("exact pinned");
      }
    }
    expect(verifyNativeAcpxInstallation).not.toHaveBeenCalled();
  });

  it("preserves v20 history while binding the controller-owned monitor continuation", async () => {
    const prior = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v20-identity.json", import.meta.url), "utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v21-mainline-monitor-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "semanticCompletionContractSourceSha256", "semanticContinuationSourceSha256", "semanticDirectDriverSourceSha256", "semanticSidecarSourceSha256",
    ]);
    expect(Object.keys(current.declaration).filter(key => !Object.hasOwn(prior.declaration, key))).toEqual(["semanticContinuationSourceSha256"]);
    expect(Object.keys(prior.declaration).every(key => Object.hasOwn(current.declaration, key))).toBe(true);
    expect(isSupportedAcpxProfileVersion("copilot", 20)).toBe(true);
    const sorted = Object.fromEntries(Object.entries(prior.declaration).sort(([a], [b]) => a.localeCompare(b)));
    expect(`sha256:${createHash("sha256").update(JSON.stringify(sorted)).digest("hex")}`).toBe(prior.commandDigest);
    await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
      agentProfileVersion: 20, commandDigest: prior.commandDigest })).rejects.toThrow("exact pinned");
  });

  it("preserves v22 history while binding the Claude-only preload metadata branch", async () => {
    const prior = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-mainline-v22-identity.json", import.meta.url), "utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-mainline-v23-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort())
      .toEqual(["agentProfileVersion", "semanticBridgeSourceSha256"]);
    expect(Object.keys(current.declaration).sort()).toEqual(Object.keys(prior.declaration).sort());
    expect(isSupportedAcpxProfileVersion("copilot", 22)).toBe(true);
    const sorted = Object.fromEntries(Object.entries(prior.declaration).sort(([a], [b]) => a.localeCompare(b)));
    expect(`sha256:${createHash("sha256").update(JSON.stringify(sorted)).digest("hex")}`).toBe(prior.commandDigest);
    await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
      agentProfileVersion: 22, commandDigest: prior.commandDigest })).rejects.toThrow("exact pinned");
  });

  it("preserves v23 history while binding shared observability diagnostic redaction", () => {
    const prior = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-mainline-v23-identity.json", import.meta.url), "utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-mainline-v24-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "semanticSidecarSourceSha256",
    ]);
    expect(isSupportedAcpxProfileVersion("copilot", 23)).toBe(true);
    expect(current.commandDigest).not.toBe(prior.commandDigest);
  });

  it("preserves v85 while binding runtime activity delivery in v86", () => {
    const priorBytes = readFileSync(new URL("../../../test/fixtures/copilot-profile-v85-identity.json", import.meta.url));
    expect(createHash("sha256").update(priorBytes).digest("hex")).toBe("8fa80171d8ad2c39cccbf663bd85ec3f3f618e85e699e15300bc0a0f582e582a");
    const prior = JSON.parse(priorBytes.toString("utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v86-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "nativeSessionRuntimeSourceSha256", "profileCompatibilitySourceSha256", "runtimeRequestBridgeSourceSha256", "runtimeRequestFacadeSourceSha256",
    ]);
    expect(isSupportedAcpxProfileVersion("copilot", 85)).toBe(true);
  });

  it("preserves v86 while binding activity attachment settlement in v87", () => {
    const priorBytes = readFileSync(new URL("../../../test/fixtures/copilot-profile-v86-identity.json", import.meta.url));
    expect(createHash("sha256").update(priorBytes).digest("hex")).toBe("680311f53c7d455436d32d6935ee5f8bbd632c052448d38b2d73951df429f442");
    const prior = JSON.parse(priorBytes.toString("utf8"));
    const current = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-profile-v87-identity.json", import.meta.url), "utf8"));
    expect(Object.keys(current.declaration).filter(key => current.declaration[key] !== prior.declaration[key]).sort()).toEqual([
      "agentProfileVersion", "harnessSessionSourceSha256", "profileCompatibilitySourceSha256", "runtimeRequestFacadeSourceSha256",
    ]);
    expect(isSupportedAcpxProfileVersion("copilot", 86)).toBe(true);
  });

  it("pins the unchanged executable plus complete patched distribution on every target platform", () => {
    const fixture = JSON.parse(readFileSync(new URL("../../../test/fixtures/copilot-message-identity-distributions-1.0.88.json", import.meta.url), "utf8"));
    const script = readFileSync(new URL("../../../scripts/materialize-copilot-binary.mjs", import.meta.url), "utf8");
    const records = [...script.matchAll(/"(darwin-arm64|darwin-x64|linux-x64)": Object\.freeze\(\{ packageName: "[^"]+", executableDigest: "([a-f0-9]+)", size: (\d+)/g)];
    expect(records).toHaveLength(3);
    for (const [, platform, sha256, size] of records) {
      const platformFixture = fixture.platforms[platform!];
      expect(platformFixture.executableSha256).toBe(sha256);
      expect(platformFixture.entries).toContainEqual({ path: "copilot", sha256, size: Number(size), executable: true });
      expect(platformFixture.entries.find((entry: { path: string }) => entry.path === "distribution/app.js").sha256).toBe(fixture.patchedAppSha256);
      expect(platformFixture.entries.some((entry: { path: string }) => entry.path === `distribution/prebuilds/${platform}/runtime.node`)).toBe(true);
      const digest = createHash("sha256").update(JSON.stringify(platformFixture.entries)).digest("hex");
      expect(platformFixture.closureSha256).toBe(digest);
      expect(COPILOT_CLOSURE_SHA256[platform as keyof typeof COPILOT_CLOSURE_SHA256]).toBe(digest);
    }
  });
  it("ignores ambient executable selection and supplies only pinned native launch inputs", () => withCopilotTestPlatform("x64", async () => {
    const openCommand = vi.fn();
    vi.mocked(verifyNativeAcpxInstallation).mockResolvedValueOnce({ commandDigest: "sha256:closure", agentServerPackageJsonPath: "/verified/closure.json", agentRuntimePackageJsonPath: null, openCommand });
    const before = process.env.COPILOT_PATH;
    process.env.COPILOT_PATH = "/untrusted/copilot";
    try {
      const result = await verifyCopilotInstallation(QUALIFIED_ACPX_PROFILES.copilot);
      const root = fileURLToPath(new URL(`../../../provider-assets/copilot/${process.platform}-${process.arch}`, import.meta.url));
      expect(verifyNativeAcpxInstallation).toHaveBeenCalledWith({
        distributionRoot: root, manifestPath: `${root}/.corpforge-copilot-closure.json`,
        expectedClosureSha256: COPILOT_CLOSURE_SHA256[`${process.platform}-${process.arch}` as keyof typeof COPILOT_CLOSURE_SHA256],
        executable: "copilot", fixedArguments: COPILOT_LAUNCH_ARGUMENTS, isolatedCacheEnvironmentName: "COPILOT_PKG_CACHE_HOME",
        copilotDistributionDirectory: "distribution",
      });
      expect(result.commandDigest).toBe(QUALIFIED_ACPX_PROFILES.copilot.commandDigest);
      expect(result.openCommand).toBe(openCommand);
    } finally { if (before === undefined) delete process.env.COPILOT_PATH; else process.env.COPILOT_PATH = before; }
  }));
  it("rejects an unpinned linux-arm64 distribution before native file access", () => withCopilotTestPlatform("arm64", async () => {
    vi.mocked(verifyNativeAcpxInstallation).mockClear();
    await expect(verifyCopilotInstallation(QUALIFIED_ACPX_PROFILES.copilot)).rejects.toThrow(/^Copilot native distribution is not pinned for linux-arm64$/);
    expect(verifyNativeAcpxInstallation).not.toHaveBeenCalled();
  }));
  it("rejects changed profile identities before native file access", async () => {
    vi.mocked(verifyNativeAcpxInstallation).mockClear();
    for (const override of [{ agentServerVersion: "latest" }, { commandDigest: "sha256:untrusted" }, { commandDigest: "sha256:e4383c48ad21898dfe38609fdc8c0fa9a76dfcb8582a64b5415f107846904aa9" }, { agent: "cursor" }, { agentProfileVersion: 1 }, { agentProfileVersion: 2 }, { agentProfileVersion: 3 }, { agentProfileVersion: 4 }, { agentProfileVersion: 5 }, { agentProfileVersion: 6 }, { agentProfileVersion: 7 }, { agentProfileVersion: 8 }, { agentProfileVersion: 9 }, { agentProfileVersion: 10 }, { agentProfileVersion: 17 }, { agentProfileVersion: 18 }, { agentProfileVersion: 19 }]) {
      await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot, ...override } as never)).rejects.toThrow("exact pinned");
    }
    expect(verifyNativeAcpxInstallation).not.toHaveBeenCalled();
  });
});
