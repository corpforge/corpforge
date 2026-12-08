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
        "client.py": "7f7f7873cd8cafd4bf39ce47778db32c025dda0e47496dee0bde53dcd1ec2c67",
        "detector.sh": "e39dce0955f7b5fa940dcd711f5e0b15730f7aadea8e7a210fa461b1fc5a187a",
        "instructions.md": "d80154ab1477b00efd15f120774447ffe97c42dcdc3d10f5ff54f5fcf4b3630b"
    },
    "2": {
        "client.py": "4a62d22f65cd6a2c6764f14a6e52ff022e0e37d8d99720c594c265f0fad3309a",
        "detector.sh": "000940312614c30271e508feb142d96b84c5991c6648101426c7c8fc4b826104",
        "instructions.md": "cafff852294c5ff873366ddaea1c5904e6581515f2ee71bb2863a1d5f92121a9"
    },
    "3": {
        "client.py": "434063b00e147674b947488d95e09157afb78f739899c3d5827651420b3d8044",
        "detector.sh": "000940312614c30271e508feb142d96b84c5991c6648101426c7c8fc4b826104",
        "instructions.md": "d0a47a1ebdb3898922523ddb8454e03ab5aeae7313195a929f30824b2cf14123"
    },
    "4": {
        "client.py": "449f4293dcd3a031e2f86b78e0686bf9a941424ddbca886b27a51ad2afeb84f0",
        "detector.sh": "000940312614c30271e508feb142d96b84c5991c6648101426c7c8fc4b826104",
        "instructions.md": "c303954d130a0e3cb095f3c1deb71f864e36761601f657170996c49c93119786"
    },
    "5": {
        "client.py": "e1c61c64782793783c860fa77c4efa304c180a2dc33810dd560c56165f8b8af0",
        "detector.sh": "0ca1f38e60adfe996d9426a5ad9dc3e466e80ef1797d6a958f53df9972b8179f",
        "instructions.md": "12f4aebd459c3385a7faa2136c45a14274d199c892eb95f4b473bcf5a1c0fcd8"
    },
    "6": {
        "client.py": "f1c53ff9b4c783a64bc230d65bf0fc43efc9b8289940f55ad5f6272e1f8f26ac",
        "detector.sh": "0ca1f38e60adfe996d9426a5ad9dc3e466e80ef1797d6a958f53df9972b8179f",
        "instructions.md": "e876f49eb13020b0fab2a5720b425af69527f69377e77df061e8b4f687fc48b1"
    },
    "7": {
        "client.py": "bf4d4ded9393ef66cacb114d06e5879f4cd8d3d472328d81228ccc38079094a5",
        "detector.sh": "0ca1f38e60adfe996d9426a5ad9dc3e466e80ef1797d6a958f53df9972b8179f",
        "instructions.md": "a05e47cd7a3cfa7b3411e60bd6265275954688c900cfed178d1fb226a380231b"
    },
    "8": {
        "client.py": "416ffb0d0adb233fc3f8b164e9e7bc352e8987c54ee2a9274e1d573c4f24899d",
        "detector.sh": "0ca1f38e60adfe996d9426a5ad9dc3e466e80ef1797d6a958f53df9972b8179f",
        "instructions.md": "58ef63476c4757390d103eefb3842a120f5ec97164f8514c0abc80fdbd87acc8"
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
    "sha256": "e1c61c64782793783c860fa77c4efa304c180a2dc33810dd560c56165f8b8af0"
  },
  "detector.sh": {
    "sha256": "0ca1f38e60adfe996d9426a5ad9dc3e466e80ef1797d6a958f53df9972b8179f"
  },
  "instructions.md": {
    "sha256": "12f4aebd459c3385a7faa2136c45a14274d199c892eb95f4b473bcf5a1c0fcd8"
  }
});
  });
  it("preserves the published asset4 pins after a receiver update", async () => {
    const assets = await museReceiverAssets(4);
    expect(assets.manifest.assets).toEqual({
      "client.py": { sha256: "449f4293dcd3a031e2f86b78e0686bf9a941424ddbca886b27a51ad2afeb84f0" },
      "detector.sh": { sha256: "000940312614c30271e508feb142d96b84c5991c6648101426c7c8fc4b826104" },
      "instructions.md": { sha256: "c303954d130a0e3cb095f3c1deb71f864e36761601f657170996c49c93119786" },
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
