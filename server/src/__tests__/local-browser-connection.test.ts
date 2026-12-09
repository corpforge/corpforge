import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, applyPendingMigrations, companies, companyMemberships, connectionGrants, createDb, ensurePostgresDatabase,
  heartbeatRuns, issues } from "@corpforge/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { fakeLauncher } from "./helpers/local-browser.js";

const fake = vi.hoisted(() => ({ current: null as null | ReturnType<typeof import("./helpers/local-browser.js")["fakeLauncher"]> }));
vi.mock("../services/connectors/local-browser/launcher.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../services/connectors/local-browser/launcher.js")>();
  return { ...original, playwrightChromeLauncher: () => ({ launch: (input: Parameters<ReturnType<typeof original.playwrightChromeLauncher>["launch"]>[0]) => fake.current!.launcher.launch(input) }) };
});
vi.mock("../services/connectors/local-browser/orphans.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../services/connectors/local-browser/orphans.js")>();
  return { ...original, localBrowserProcessRecord: { record: async () => "test-record", forget: async () => undefined } };
});

const { toolAccessService } = await import("../services/tool-access.js");
const { createToolGatewayService } = await import("../services/tool-gateway.js");
const { publishLiveEvent } = await import("../services/live-events.js");
const { LOCAL_BROWSER_TOOLS } = await import("../services/connectors/local-browser/catalog.js");
const { localBrowserSessions } = await import("../services/connectors/local-browser/client.js");

const external = process.env.CORPFORGE_TEST_DATABASE_URL;
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();
const actor = { actorType: "user" as const, actorId: "local-browser-reviewer" };

(support.supported ? describe : describe.skip)("Local Browser governed actions", () => {
  let db: ReturnType<typeof createDb>;
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  beforeAll(async () => {
    if (external) {
      const url = new URL(external); url.pathname = "/local_browser_" + randomUUID().replaceAll("-", "");
      await ensurePostgresDatabase(external, url.pathname.slice(1));
      await applyPendingMigrations(url.toString()); db = createDb(url.toString());
    } else { temp = await startEmbeddedPostgresTestDatabase("local-browser-connector-"); db = createDb(temp.connectionString); }
  }, 30000);
  afterAll(async () => { await localBrowserSessions().closeAll(); await db?.$client.end(); await temp?.cleanup(); });

  async function fixture(options: { deploymentExposure?: "private" | "public" } = {}) {
    fake.current = fakeLauncher();
    const [company] = await db.insert(companies).values({ name: "Local Browser fixture", issuePrefix: `L${randomUUID().slice(0, 6)}` }).returning();
    await db.insert(companyMemberships).values({ companyId: company.id, principalType: "user", principalId: actor.actorId, membershipRole: "admin", status: "active" });
    const service = toolAccessService(db);
    const connected = await service.connectGalleryApp(company.id, { galleryKey: "local-browser", connectionMethodKey: "this-computer" }, actor);
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "QA", role: "qa", adapterType: "process" }).returning();
    await service.finishGalleryAppConnection(company.id, connected.connectionId, { enabledCatalogEntryIds: connected.catalog.map(c => c.id),
      askFirstCatalogEntryIds: [], access: { agentIds: [agent.id] } }, actor);
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "Check the login page", assigneeAgentId: agent.id }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: company.id, agentId: agent.id, issueId: issue.id,
      scopeKind: "issue", invocationSource: "on_demand", status: "running", responsibleUserId: actor.actorId, contextSnapshot: { issueId: issue.id } }).returning();
    const gateway = createToolGatewayService(db, { deploymentExposure: options.deploymentExposure ?? "private" });
    const session = await gateway.createSession({ companyId: company.id, agentId: agent.id, runId: run.id, issueId: issue.id });
    const tools = await gateway.listToolsForSession(session.token);
    const call = (name: string, parameters: unknown) => {
      const tool = tools.find(t => t.upstreamToolName === name);
      expect(tool, name).toBeTruthy();
      return gateway.executeTool({ sessionToken: session.token, tool: tool!.name, parameters, idempotencyKey: randomUUID() });
    };
    return { company, connected, agent, run, tools, call, launched: fake.current.launched };
  }

  it("connects without a credential and gives the selected agent every reviewed tool", async () => {
    const f = await fixture();
    const [grant] = await db.select().from(connectionGrants).where(eq(connectionGrants.connectionId, f.connected.connectionId));
    expect(grant.credentialSecretRefs).toEqual([]);
    expect(f.connected.catalog.map(entry => entry.toolName).sort()).toEqual(LOCAL_BROWSER_TOOLS.map(tool => tool.name).sort());
    expect(f.connected.catalog.find(entry => entry.toolName === "browser_snapshot")).toMatchObject({ isReadOnly: true, isDestructive: false });
    expect(f.connected.catalog.find(entry => entry.toolName === "browser_click")).toMatchObject({ isReadOnly: false });
    expect(f.tools.map(tool => tool.upstreamToolName).sort()).toEqual(LOCAL_BROWSER_TOOLS.map(tool => tool.name).sort());
  }, 30000);

  it("drives the run's own browser through the gateway and closes it when the run ends", async () => {
    const f = await fixture();
    expect(JSON.stringify(await f.call("browser_navigate", { url: "http://localhost:5173/" }))).toContain("http://localhost:5173/");
    expect(JSON.stringify(await f.call("browser_snapshot", {}))).toContain("Sign in");
    await f.call("browser_click", { selector: "text=Sign in" });
    expect(f.launched).toHaveLength(1);
    expect(f.launched[0].actions).toEqual(["navigate http://localhost:5173/", "click text=Sign in"]);
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, f.run.id));
    publishLiveEvent({ companyId: f.company.id, type: "heartbeat.run.status", payload: { runId: f.run.id, status: "succeeded" } });
    await vi.waitFor(() => expect(f.launched[0].closed).toBe(true));
  }, 30000);

  it("refuses every action on a public deployment before starting a browser", async () => {
    const f = await fixture({ deploymentExposure: "public" });
    await expect(f.call("browser_navigate", { url: "https://example.com" })).rejects.toThrow("public deployment");
    expect(f.launched).toHaveLength(0);
  }, 30000);
});
