import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { QUALIFIED_ACPX_PROFILES } from "./qualified-profiles.js";
import { verifyCopilotInstallation } from "./copilot-installation.js";
import { isSupportedAcpxProfileVersion } from "./profile-compatibility.js";

const bytes = (name: string) => readFileSync(new URL(`../../../test/fixtures/${name}`, import.meta.url));

describe("published identities after the Cursor Cloud qualification merge", () => {
  it.each([
  [
    "copilot-profile-v72-identity.json",
    "e7e5855f523dc732311d89f67d717c7d042caf3c42ac3543b6ca6480cb062537"
  ],
  [
    "copilot-profile-v73-identity.json",
    "fcaf996a8ae13ff47c51666995988da37045f9b4a882c62159dbfe0404171f64"
  ],
  [
    "copilot-profile-v74-identity.json",
    "1054670ac8ed85650741511bebfde019a1c0321b7fc58cc72a9a4c23fd87cf1c"
  ],
  [
    "copilot-profile-v81-identity.json",
    "d32d563f08592eadcd0df1f3093e845ac52b347de5e5fa24acc3a84072cbc575"
  ],
  [
    "grok-profile-v8-identity.json",
    "08380f069e2ad93d7cd0a0ad9394691da4c82724101877f079e5c38168b2903e"
  ],
  [
    "grok-profile-v12-identity.json",
    "98f0ad88aeb67afc22eb51ab2abcb5fcdb17742f8dfd8f59f5296f0d15a6005f"
  ]
] as const)("keeps published %s byte-identical", (name, checksum) => {
    expect(createHash("sha256").update(bytes(name)).digest("hex")).toBe(checksum);
  });
});

describe("branch-only Cursor Cloud identities from 157d4119db48eff9de040d3951755e58dcbd1f0a", () => {
  it.each([
  [
    "copilot-profile-v72-cursor-cloud-candidate-historical-identity.json",
    "ff103f44d9a94bf84a87605e216ba8a2dd40e398bd147fd82a025c3979eb59bb"
  ],
  [
    "copilot-profile-v73-cursor-cloud-candidate-historical-identity.json",
    "9098c013b7ba9ec5d29beb570493ee8be4f42ec76dbcb762eda04f9e6878b4a2"
  ],
  [
    "copilot-profile-v74-cursor-cloud-candidate-historical-identity.json",
    "45086fecd18278c450e14f1f55d093a3293e5f9184e8bcfd9141220aad699934"
  ],
  [
    "grok-profile-v8-cursor-cloud-candidate-historical-identity.json",
    "814bb0b442e4764e6d9338a83070e4afe8e3a220ed57a217fc64d8dfd3b54627"
  ]
] as const)("retains %s as qualification history", async (name, checksum) => {
    const retained = bytes(name);
    expect(createHash("sha256").update(retained).digest("hex")).toBe(checksum);
    const identity = JSON.parse(retained.toString("utf8"));
    const agent = name.startsWith("copilot") ? "copilot" : "grok";
    expect(isSupportedAcpxProfileVersion(agent, identity.declaration.agentProfileVersion)).toBe(true);
    expect(identity.commandDigest).not.toBe(QUALIFIED_ACPX_PROFILES[agent].commandDigest);
    if (agent === "copilot") {
      const sorted = Object.fromEntries(Object.entries(identity.declaration).sort(([a], [b]) => a.localeCompare(b)));
      expect(`sha256:${createHash("sha256").update(JSON.stringify(sorted)).digest("hex")}`).toBe(identity.commandDigest);
      await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
        agentProfileVersion: identity.declaration.agentProfileVersion, commandDigest: identity.commandDigest })).rejects.toThrow("exact pinned");
    }
  });
});


describe("retained Cursor Cloud core profile before semantic planning", () => {
  it("keeps version 82 byte-identical and decodable without admitting its old launch identity", async () => {
    const retained = bytes("copilot-profile-v82-cursor-cloud-candidate-historical-identity.json");
    expect(createHash("sha256").update(retained).digest("hex")).toBe("911ee2efcfa0d50979150bc91c285f53d03b450805f41e8c1f05011bc3251670");
    const identity = JSON.parse(retained.toString("utf8"));
    expect(isSupportedAcpxProfileVersion("copilot", 82)).toBe(true);
    expect(identity.commandDigest).not.toBe(QUALIFIED_ACPX_PROFILES.copilot.commandDigest);
    await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot, agentProfileVersion: 82, commandDigest: identity.commandDigest })).rejects.toThrow("exact pinned");
  });
});


describe("published identities from pinned master 54cc522e864291564bc37ddc6004bfa558c02644", () => {
  it.each([
  [
    "copilot-profile-v82-identity.json",
    "673489b249207e8bea09bb7f572b28854881facdc4fd4b07eb975fb273dff795"
  ],
  [
    "copilot-profile-v83-identity.json",
    "d85083eb6919f311f6a94f57dded54f6c6d38a0571dd4347be394d7e51ca0914"
  ],
  [
    "copilot-profile-v84-identity.json",
    "9b88d9cedddd74d9203ca362cdd644677be4909c66ab24862d90d6c5f89f3b4f"
  ],
  [
    "grok-profile-v13-identity.json",
    "fdb3698f14f4a829cd11d7cdae437c71c3c8323b78fa16b950429598e2c308ab"
  ]
] as const)("preserves published %s byte-identical", (name, checksum) => {
    expect(createHash("sha256").update(bytes(name)).digest("hex")).toBe(checksum);
  });
});

describe("qualified branch-only identities from 0d968b005be9063b8c3806ecef5f75239dc5ce5b", () => {
  it.each([
  [
    "copilot-profile-v82-cursor-cloud-candidate-historical-identity.json",
    "911ee2efcfa0d50979150bc91c285f53d03b450805f41e8c1f05011bc3251670"
  ],
  [
    "copilot-profile-v83-cursor-cloud-candidate-historical-identity.json",
    "43240af262d53d6a08bb574d65a8c377edd652cdbdf7f82e7a0c88815efbd14a"
  ],
  [
    "grok-profile-v13-cursor-cloud-candidate-historical-identity.json",
    "2b8fb1b326be0b9753ba3462107e2c3cc3fb5bf7911dda295e606d7726d5d13a"
  ]
] as const)("retains %s as read-only qualification history", async (name, checksum) => {
    const retained = bytes(name);
    expect(createHash("sha256").update(retained).digest("hex")).toBe(checksum);
    const identity = JSON.parse(retained.toString("utf8"));
    const agent = name.startsWith("copilot") ? "copilot" : "grok";
    expect(isSupportedAcpxProfileVersion(agent, identity.declaration.agentProfileVersion)).toBe(true);
    expect(identity.commandDigest).not.toBe(QUALIFIED_ACPX_PROFILES[agent].commandDigest);
    if (agent === "copilot") {
      await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot,
        agentProfileVersion: identity.declaration.agentProfileVersion, commandDigest: identity.commandDigest })).rejects.toThrow("exact pinned");
    }
  });
});


describe("published Core041 profile history", () => {
  it("retains v85 bytes without admitting its stale shared bridge", async () => {
    const retained = bytes("copilot-profile-v85-cursor-cloud-qualification-historical-identity.json");
    expect(createHash("sha256").update(retained).digest("hex")).toBe("772522a335e90ee4106035a0823bc473998fafc1a2f56dd690a4730428c04bfe");
    const identity = JSON.parse(retained.toString("utf8"));
    expect(isSupportedAcpxProfileVersion("copilot", 85)).toBe(true);
    await expect(verifyCopilotInstallation({ ...QUALIFIED_ACPX_PROFILES.copilot, agentProfileVersion: 85, commandDigest: identity.commandDigest })).rejects.toThrow("exact pinned");
  });
});
