import { readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { QUALIFIED_ACPX_PROFILE_DATA } from "./generated-profiles.js";
import { isSupportedAcpxProfileVersion } from "./profile-compatibility.js";

// A profile version changes only to reset saved sessions on purpose. An upstream
// release changes the commandDigest and keeps the version; a new provider starts
// at 1. Update this table, with the reason, only for a deliberate reset.
const PROFILE_VERSIONS: Readonly<Record<string, number>> = {
  antigravity: 1, claude: 1, codex: 1, copilot: 92, cursor: 17, grok: 20, pi: 37,
  // Released Kimi uses revision 17 to refuse saved pending-candidate sessions.
  // The upstream-only attestation migration retains that existing revision.
  kimi: 17,
};

describe("ACPX profile versions", () => {
  it("change only for a deliberate session reset", () => {
    for (const [agent, profile] of Object.entries(QUALIFIED_ACPX_PROFILE_DATA)) {
      expect(profile.agentProfileVersion, `${agent}: a profile version bump resets every saved ${agent} session. `
        + "An upstream release changes only the commandDigest. See rules/acpx-profile-identity.mdc.")
        .toBe(PROFILE_VERSIONS[agent] ?? 1);
    }
  });
});

describe("historical ACPX profile decoding", () => {
  it("keeps both reconciled historical lineages immutable and decode-only", () => {
    const lineage = JSON.parse(readFileSync(new URL("../../../test/fixtures/profile-history-lineage.json", import.meta.url), "utf8")) as {
      schema: string; historicalDecodeOnly: boolean; executionRequiresExactCurrentProfile: boolean;
      records: Array<{ path: string; originRevision: string; sha256: string; agent: keyof typeof QUALIFIED_ACPX_PROFILE_DATA;
        version: number; commandDigest: string; launchAuthority: boolean }>;
    };
    expect(lineage.schema).toBe("corpforge.acpx-profile-history-lineage.v1");
    expect(lineage.historicalDecodeOnly).toBe(true);
    expect(lineage.executionRequiresExactCurrentProfile).toBe(true);
    const reconciled = lineage.records.filter(record => [
      "42e9d3d710a2ef5b387f9bb29bf615973b4adba9", "59da15066acd2077b1161b06217acfbd11f8da04",
    ].includes(record.originRevision));
    expect(reconciled).toHaveLength(6);
    const paths = new Set<string>();
    for (const record of reconciled) {
      expect(paths.has(record.path), record.path).toBe(false);
      paths.add(record.path);
      expect(record.originRevision, record.path).toMatch(/^[a-f0-9]{40}$/u);
      expect(record.launchAuthority, record.path).toBe(false);
      const bytes = readFileSync(new URL(`../../../../../${record.path}`, import.meta.url));
      expect(createHash("sha256").update(bytes).digest("hex"), record.path).toBe(record.sha256);
      const identity = JSON.parse(bytes.toString("utf8"));
      expect(identity.declaration.agent, record.path).toBe(record.agent);
      expect(identity.declaration.agentProfileVersion, record.path).toBe(record.version);
      expect(identity.commandDigest, record.path).toBe(record.commandDigest);
      expect(isSupportedAcpxProfileVersion(record.agent, record.version), record.path).toBe(true);
      expect(identity.commandDigest, record.path).not.toBe(QUALIFIED_ACPX_PROFILE_DATA[record.agent].commandDigest);
    }
  });

  it.each([
    ["copilot", "copilot-profile-v88-identity.json", "9b1ec0fc78deec790b219d035c7ac4c445cf0e6b75601ab9015cff435e4746db", "published cd5"],
    ["copilot", "copilot-profile-v88-cursor-cloud-qualification-historical-identity.json", "ecc95c7da634c38d85ac1b049b7f6cdc6d35936d02ef69416f76351b42bc8772", "private Cloud qualification"],
    ["grok", "grok-profile-v15-identity.json", "e67c80462db573f012d3dc47b5596badb51c2fcc95384d5e91b41b0e3599506f", "published cd5"],
    ["grok", "grok-profile-v15-cursor-cloud-qualification-historical-identity.json", "065a275fe96102413fdaf52c8bccf3e068c96e1b185e8dd4406ddef66671cb26", "private Cloud qualification"],
    ["copilot", "copilot-profile-v86-identity.json", "680311f53c7d455436d32d6935ee5f8bbd632c052448d38b2d73951df429f442", "published a8"],
    ["copilot", "copilot-profile-v86-cursor-cloud-qualification-historical-identity.json", "f99fe8f2ca169718938591d257036c05057a7f3d1799ec4e8be3862eb45b6f61", "private Cloud qualification"],
    ["copilot", "copilot-profile-v87-identity.json", "aaf34bb4a70210556c28ad7000f690cc4f5673e6d540709cbc782f2dec2e58e2", "published a8"],
    ["copilot", "copilot-profile-v87-cursor-cloud-qualification-historical-identity.json", "ba1160025f0ca4cc5d9043ed8739ae2ce6987e4162be9368b5aa069363949adf", "private Cloud qualification"],
    ["copilot", "copilot-profile-v85-identity.json", "8fa80171d8ad2c39cccbf663bd85ec3f3f618e85e699e15300bc0a0f582e582a", "published ed8"],
    ["copilot", "copilot-profile-v85-cursor-cloud-qualification-historical-identity.json", "772522a335e90ee4106035a0823bc473998fafc1a2f56dd690a4730428c04bfe", "private Cloud qualification"],
    ["grok", "grok-profile-v14-identity.json", "f45cf589c14cc0bdeeeaabfac67f26e9cb9571aeb662862a3123fae86dbb758e", "published ed8"],
    ["grok", "grok-profile-v14-cursor-cloud-qualification-historical-identity.json", "c02a25a7f7a4577e331860688bc0a868e73cf33f3e83dcf55ee9f078ce73924d", "private Cloud qualification"],
  ] as const)("keeps %s identity %s immutable and decode-only", (agent, filename, checksum, _source) => {
    const bytes = readFileSync(new URL(`../../../test/fixtures/${filename}`, import.meta.url));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(checksum);
    const identity = JSON.parse(bytes.toString("utf8"));
    expect(isSupportedAcpxProfileVersion(agent, identity.declaration.agentProfileVersion)).toBe(true);
    expect(identity.commandDigest).not.toBe(QUALIFIED_ACPX_PROFILE_DATA[agent].commandDigest);
  });

  it("decodes every retained Copilot identity so saved runs can reach recovery", () => {
    const root = new URL("../../../test/fixtures/", import.meta.url);
    const files = readdirSync(root).filter(name => /^copilot-profile-v\d+.*-identity\.json$/u.test(name));
    expect(files.length).toBeGreaterThan(30);
    for (const file of files) {
      const identity = JSON.parse(readFileSync(new URL(file, root), "utf8"));
      expect(isSupportedAcpxProfileVersion("copilot", identity.declaration.agentProfileVersion), file).toBe(true);
    }
  });
  it("decodes every retained Grok identity so saved runs can reach recovery", () => {
    const root = new URL("../../../test/fixtures/", import.meta.url);
    const files = readdirSync(root).filter(name => /^grok-profile-v\d+.*-identity\.json$/u.test(name));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const identity = JSON.parse(readFileSync(new URL(file, root), "utf8"));
      expect(isSupportedAcpxProfileVersion("grok", identity.declaration.agentProfileVersion), file).toBe(true);
    }
  });
  it("decodes every revision from 1 through the current one so saved runs reach recovery", () => {
    for (const [agent, current] of Object.entries(QUALIFIED_ACPX_PROFILE_DATA)) {
      for (let version = 1; version <= current.agentProfileVersion; version += 1) {
        expect(isSupportedAcpxProfileVersion(agent, version), `${agent} v${version}`).toBe(true);
      }
    }
  });
  it("does not decode a revision newer than the current one", () => {
    for (const agent of ["copilot", "grok", "pi", "cursor", "antigravity", "kimi"] as const) {
      expect(isSupportedAcpxProfileVersion(agent, QUALIFIED_ACPX_PROFILE_DATA[agent].agentProfileVersion + 1)).toBe(false);
    }
  });
  it("keeps Claude and Codex revisions 1 through 5 decodable", () => {
    for (const agent of ["claude", "codex"]) {
      expect(isSupportedAcpxProfileVersion(agent, 5)).toBe(true);
      expect(isSupportedAcpxProfileVersion(agent, 6)).toBe(false);
    }
  });
  it.each([0, -1, 1.5, "11", null, undefined, NaN, Number.MAX_SAFE_INTEGER + 1])("rejects invalid revisions: %s", version => {
    expect(isSupportedAcpxProfileVersion("cursor", version)).toBe(false);
  });
  it.each(["unknown", "toString", "__proto__"])("rejects unregistered providers: %s", agent => {
    expect(isSupportedAcpxProfileVersion(agent, 1)).toBe(false);
  });
});
