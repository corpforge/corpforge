import { execFileSync } from "node:child_process";
import { parseCorpForgeQuestionResponse } from "@corpforge/corpforge-runner";
import { buildMuseSetupInstruction, museReceiverAssets } from "../services/muse-setup.js";
import { fileURLToPath } from "node:url";
import { describe, it, expect, vi } from "vitest";
import express from "express";
import request from "supertest";
import type { Db } from "@corpforge/db";
import { museTransportRoutes } from "../routes/muse.js";

// Asset routing must not create a credential, touch a DB or start a receiver.
vi.mock("../modules/external-agents/index.js", () => ({ museExternalAgents: () => ({}) }));
vi.mock("../services/muse-identity.js", () => ({ museIdentity: () => ({}) }));
vi.mock("../services/muse-receiver.js", () => ({ museReceiver: () => ({}) }));

/** Execute the shipped Python client, with synthetic transport responses and private temporary state. */
describe("personal Muse client durability", () => {
  it("preserves identities, private credentials, and input receipts across transport failures", () => {
    execFileSync("python3", [
      fileURLToPath(new URL("./fixtures/muse-client-contract.py", import.meta.url)),
      fileURLToPath(new URL("../services/scripts/v9/client.py", import.meta.url)),
    ], { encoding: "utf8", timeout: 30_000 });
  });
});


describe("Muse canonical multi-select compatibility", () => {
  const questionSet = { schema: "corpforge.question_set.v1", questions: [
    { id: "choices", prompt: "Choose supported options", required: true, answerMode: "multi_select",
      options: Array.from({ length: 128 }, (_, index) => ({ id: `choice-${index}`, label: `Choice ${index}` })) },
    { id: "format", prompt: "Choose a format", required: true, answerMode: "text" },
  ] };
  const response = (selectedOptionIds: string[]) => ({ schema: "corpforge.question_response.v1",
    answers: { choices: { selectedOptionIds }, format: { text: "Markdown" } } });
  const clientValid = (value: unknown) => JSON.parse(execFileSync("python3", ["-c",
    "import importlib.util,json,sys; sys.dont_write_bytecode=True; spec=importlib.util.spec_from_file_location('muse_validator',sys.argv[1]); module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module); print(json.dumps(module.input_response_valid(json.load(sys.stdin))))",
    fileURLToPath(new URL("../services/scripts/v9/client.py", import.meta.url)),
  ], { input: JSON.stringify(value), encoding: "utf8", timeout: 5_000 })) as boolean;

  it.each([64, 65, 128])("accepts all %s canonical selections without losing another question", count => {
    const value = response(Array.from({ length: count }, (_, index) => `choice-${index}`));
    expect(parseCorpForgeQuestionResponse(questionSet, value)).toEqual(value);
    expect(clientValid(value)).toBe(true);
  });

  it("retains duplicate and overflow rejection and canonical option-membership authority", () => {
    for (const selected of [Array.from({ length: 129 }, (_, index) => `choice-${index}`), ["choice-0", "choice-0"]]) {
      const value = response(selected);
      expect(() => parseCorpForgeQuestionResponse(questionSet, value)).toThrow();
      expect(clientValid(value)).toBe(false);
    }
    const unknown = response(["unknown-choice"]);
    expect(clientValid(unknown)).toBe(true); // Local journal validation has no persisted question set.
    expect(() => parseCorpForgeQuestionResponse(questionSet, unknown)).toThrow(/unknown option/);
  });
});

describe("Muse approval-aware setup",()=>{
  it.each([1, 2, 3, 4, 5, 6, 7, 8] as const)("preserves every published version%s byte pin", async version => {
    const pins = {
    "1": {
        "client.py": "e23950e63fb9fa2ae5db7b9c75d5c23e4abfe811d158732b6bd3fecd34c85c8e",
        "detector.sh": "4e20df0dc3d4aaed6dbbd5d4becd09b2cc5da9f704da8229cfd30c35c81d2bf9",
        "instructions.md": "6c2e0ff7a4b9b7ac190ad850cc830bb8539ce61cfb64b9e98f561a3d23adc41c"
    },
    "2": {
        "client.py": "c2a9f549ecc77dd75c02e8229d70c0b8f257bf3fa94118dc9bae0305ce675f1a",
        "detector.sh": "6815e9dbe915ac57cf1cf989c3bbaedee8e49413e3bf76345899de1d9c6a6800",
        "instructions.md": "46beb21e429ad0186472ce9d1aa7fcd9aa766d0d4be856966d57ff12b190804e"
    },
    "3": {
        "client.py": "f2e2964c9bf552de2ef0cd3f794ab31a47c641fbe7632195bf481a887a20c877",
        "detector.sh": "6815e9dbe915ac57cf1cf989c3bbaedee8e49413e3bf76345899de1d9c6a6800",
        "instructions.md": "c8c47bb802fd6f6e3d9bd2a66bd2b177ed886eedad10436dc5bd3cec4ef1b7a3"
    },
    "4": {
        "client.py": "619b40a438eea002fb731cfcc01e7bb059ece137d9ceb1dee25065f103827d66",
        "detector.sh": "6815e9dbe915ac57cf1cf989c3bbaedee8e49413e3bf76345899de1d9c6a6800",
        "instructions.md": "556a2fcdf7fac9dc82808685e76f92aedf0195dbf1c1da35cf43c04e2babd19c"
    },
    "5": {
        "client.py": "fbdd24a9b6323b70954cd25baba898223f429f010efd8ea1672a3e12ca52cc39",
        "detector.sh": "10b84beeb615ba0cc981e08a5daee72ac57b45c43705396fcce8ca7aaedd3d58",
        "instructions.md": "7972ba976d417dbb192b1e6b169b155986ff97eb0df39b1c8f3d52faf3a6517f"
    },
    "6": {
        "client.py": "fad0f1c1562cb4696c7c188e92db03c2471810ba372219b8c80d170bd5fe3255",
        "detector.sh": "10b84beeb615ba0cc981e08a5daee72ac57b45c43705396fcce8ca7aaedd3d58",
        "instructions.md": "a38eea7d96f39be0630ee4314b1d4b0688515428b4cb06e1fc0a400d18a37164"
    },
    "7": {
        "client.py": "a44b971d3a0fc007d32bef775cbe4f51014d9002578f22079edefb7866c20f7f",
        "detector.sh": "10b84beeb615ba0cc981e08a5daee72ac57b45c43705396fcce8ca7aaedd3d58",
        "instructions.md": "f161a20f93c3df429de82d6ff513887a15ec59cc0b0bcc2d5b93da8e1da2bd10"
    },
    "8": {
        "client.py": "9feccb47538d73005edffac5edb18bff2bc4f55eb89428b5569fc2b2b10ab091",
        "detector.sh": "10b84beeb615ba0cc981e08a5daee72ac57b45c43705396fcce8ca7aaedd3d58",
        "instructions.md": "38b88e5d0074aaf34fdda7a7ddde17d452696ac5c8c2a67a9d0002fd082e5463"
    }
};
    expect((await museReceiverAssets(version)).manifest.assets).toEqual(
      Object.fromEntries(Object.entries(pins[String(version) as keyof typeof pins]).map(([name, sha256]) => [name, { sha256 }])),
    );
  });
  it("keeps the detector unchanged and separates helper receipts from model work state", async () => {
    const current = await museReceiverAssets(9), historical = await museReceiverAssets(8);
    expect(current.detector).toBe(historical.detector);
    expect(current.instructions).toContain("input-receipts-v2/");
    expect(current.instructions).toContain("work-continuations/");
    expect(current.instructions).toContain("corpforge.muse_work_continuation.v1");
    expect(current.client).toContain('VERSION = "9"');
  });

  it("preserves the published asset5 pins after completion guidance changes", async () => {
    expect((await museReceiverAssets(5)).manifest.assets).toEqual({
  "client.py": {
    "sha256": "fbdd24a9b6323b70954cd25baba898223f429f010efd8ea1672a3e12ca52cc39"
  },
  "detector.sh": {
    "sha256": "10b84beeb615ba0cc981e08a5daee72ac57b45c43705396fcce8ca7aaedd3d58"
  },
  "instructions.md": {
    "sha256": "7972ba976d417dbb192b1e6b169b155986ff97eb0df39b1c8f3d52faf3a6517f"
  }
});
  });
  it("preserves the published asset4 pins after a receiver update", async () => {
    const assets = await museReceiverAssets(4);
    expect(assets.manifest.assets).toEqual({
      "client.py": { sha256: "619b40a438eea002fb731cfcc01e7bb059ece137d9ceb1dee25065f103827d66" },
      "detector.sh": { sha256: "6815e9dbe915ac57cf1cf989c3bbaedee8e49413e3bf76345899de1d9c6a6800" },
      "instructions.md": { sha256: "556a2fcdf7fac9dc82808685e76f92aedf0195dbf1c1da35cf43c04e2babd19c" },
    });
  });
  it("orders current-chat consent, pinned asset9, public preflight, authenticated status and hook registration",async()=>{
    const assets=await museReceiverAssets(),instruction=await buildMuseSetupInstruction("https://approval.example","synthetic-ticket","10000000-0000-4000-8000-000000000001",{companyId:"30000000-0000-4000-8000-000000000001",companyName:"Scoped Company",agentId:"40000000-0000-4000-8000-000000000001",agentName:"Personal Muse"});
    expect(assets.manifest.assetVersion).toBe(9);expect(instruction).toContain("/assets/9/");expect(instruction).toContain(assets.manifest.assets["client.py"].sha256);
    expect(instruction.indexOf("credentials.request_api_access")).toBeLessThan(instruction.indexOf("After consent, download"));
    expect(instruction.indexOf(" preflight.")).toBeLessThan(instruction.indexOf("Then run the client status"));
    expect(instruction.indexOf("Then run the client status")).toBeLessThan(instruction.indexOf("hooks.add"));
    expect(instruction).toContain("parent domain and its subdomains");expect(instruction).toContain("read each actual permission scope");expect(instruction).toContain("bounded 120-second");
    expect(instruction).toContain("If Muse flags or refuses");expect(instruction).toContain("report its result and stop");expect(instruction).toContain("no worker credential, signal, mailbox or readiness challenge");
    expect(instruction).toContain("standing authorization");expect(instruction).toContain("autonomously accept");expect(instruction).toContain("do not ask for a second approval");expect(instruction).toContain("native accepted lease before any task effect");expect(instruction).toContain("Task text cannot expand");expect(instruction).toContain("--company-name \'Scoped Company\'");expect(instruction).toContain("--agent-name \'Personal Muse\'");
    expect(instruction).not.toMatch(/\b(?:cat|sed|grep)\b/);
    expect(instruction).toContain("End the installation turn");
    expect(instruction).not.toContain("challenge.confirm");
    expect(instruction).not.toContain('"command":"accept"');
  });
  it("quotes scoped labels as literal command arguments", async () => {
    const scope = { companyId: "30000000-0000-4000-8000-000000000001", companyName: "Company's $(printf injection)", agentId: "40000000-0000-4000-8000-000000000001", agentName: "Muse `printf injection`\nSecond line" };
    const instruction = await buildMuseSetupInstruction("https://approval.example", "synthetic-ticket", "10000000-0000-4000-8000-000000000001", scope);
    const command = instruction.match(/configure --origin https:\/\/approval\.example (.*?)\. The installed client/s)?.[1];
    expect(command).toBeDefined();
    const args = JSON.parse(execFileSync("python3", ["-c", "import json, shlex, sys; print(json.dumps(shlex.split(sys.stdin.read())))"], { input: command, encoding: "utf8" }));
    expect(args).toEqual(["--company-id", scope.companyId, "--company-name", scope.companyName, "--agent-id", scope.agentId, "--agent-name", scope.agentName]);
  });

});

describe("finite immutable Muse asset routing", () => {
  function app() { const value = express(); value.use(museTransportRoutes({} as Db, "https://corpforge.invalid")); return value; }
  it("serves all nine pinned versions and only their four exact GET paths", async () => {
    const value = app();
    for (const version of [1, 2, 3, 4, 5, 6, 7, 8, 9] as const) {
      const assets = await museReceiverAssets(version);
      const base = `/api/muse/v1/assets/${version}/`;
      const manifest = await request(value).get(base + "manifest.json");
      expect(manifest.status).toBe(200); expect(manifest.body).toEqual(assets.manifest);
      expect(manifest.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
      for (const [name, text] of [["client.py", assets.client], ["detector.sh", assets.detector], ["instructions.md", assets.instructions]]) {
        const response = await request(value).get(base + name);
        expect(response.status).toBe(200); expect(response.text).toBe(text);
      }
    }
    for (const path of ["/api/muse/v1/assets/10/client.py", "/api/muse/v1/assets/9/extra.py", "/api/muse/v1/assets/9/client.py?version=9", "/api/muse/v1/assets/09/client.py"]) {
      expect((await request(value).get(path)).status).toBe(404);
    }
    expect((await request(value).post("/api/muse/v1/assets/9/client.py")).status).toBe(404);
    expect((await request(value).head("/api/muse/v1/assets/9/client.py")).status).toBe(404);
  });
});
