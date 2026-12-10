import { randomUUID } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { activityLog, agents, applyPendingMigrations, issueComments, companies, companyMemberships, connectionGrants, createDb, ensurePostgresDatabase,
  heartbeatRuns, issueThreadInteractions, issues, toolInvocations } from "@corpforge/db";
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
const { localBrowserSessions, openLocalBrowserWindow, closeLocalBrowserWindow, localBrowserWindowState } = await import("../services/connectors/local-browser/client.js");
const { localBrowserProfileDirectory } = await import("../services/connectors/local-browser/profiles.js");
const { connectionIntentService } = await import("../services/connection-intents.js");
const { toolAccessRoutes } = await import("../routes/tool-access.js");
const { wakeAfterLocalBrowserHandover, wakeWhenLocalBrowserFree } = await import("../services/connectors/local-browser/handover-wake.js");
const { errorHandler } = await import("../middleware/error-handler.js");
const { resolveNativeRuntimeMcpSnapshot } = await import("../services/native-runtime/runtime-context.js");
const { buildCorpforgeRuntimeMcpServers } = await import("../services/heartbeat/run-preparation.js");
const { createAssignedMcpTools } = await import("../services/native-runtime/assigned-mcp-tools.js");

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

  async function fixture(options: { deploymentExposure?: "private" | "public"; profile?: "fresh" | "saved" } = {}) {
    fake.current = fakeLauncher();
    const [company] = await db.insert(companies).values({ name: "Local Browser fixture", issuePrefix: `L${randomUUID().slice(0, 6)}` }).returning();
    await db.insert(companyMemberships).values({ companyId: company.id, principalType: "user", principalId: actor.actorId, membershipRole: "admin", status: "active" });
    const service = toolAccessService(db);
    const connected = await service.connectGalleryApp(company.id, { galleryKey: "local-browser", connectionMethodKey: "this-computer",
      ...(options.profile ? { configValues: { profile: options.profile } } : {}) }, actor);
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
    return { company, connected, agent, issue, run, gateway, sessionToken: session.token, tools, call, launched: fake.current.launched };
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

  it("reports a granted connection as ready, completes its card and delivers its tools to the agent runtime", async () => {
    vi.stubEnv("CORPFORGE_API_URL", "http://127.0.0.1:3100");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const f = await fixture();
    const intents = connectionIntentService(db);
    const claims = { sub: f.agent.id, company_id: f.company.id, run_id: f.run.id, responsible_user_id: actor.actorId };
    expect((await intents.search(claims, "local-browser")).results).toContainEqual(expect.objectContaining({
      service: "local-browser", state: "ready", connectionId: f.connected.connectionId,
    }));
    expect(await intents.request(claims, "local-browser")).toMatchObject({
      state: "ready", connectionId: f.connected.connectionId, interactionId: null,
    });
    const [card] = await db.insert(issueThreadInteractions).values({
      companyId: f.company.id, issueId: f.issue.id, sourceRunId: f.run.id,
      kind: "connection_intent", status: "pending", addresseeUserId: actor.actorId,
      requestedResolverPolicy: "human_only", effectiveResolverPolicy: "human_only",
      payload: { version: 1, serviceSlug: "local-browser", serviceName: "Local Browser",
        requestingAgentId: f.agent.id, requestingAgentName: f.agent.name, phase: "requested" },
    }).returning();
    expect(await intents.complete(card.id, f.connected.connectionId, actor.actorId, { canManageOrganizationGrant: true })).toMatchObject({
      status: "accepted", result: { outcome: "connected", connectionId: f.connected.connectionId },
    });

    const snapshot = await resolveNativeRuntimeMcpSnapshot({ db, agent: f.agent, runId: f.run.id });
    expect(snapshot.bindingId).not.toBeNull();
    const servers = await buildCorpforgeRuntimeMcpServers({ db, agent: f.agent, runId: f.run.id, expectedAssignmentDigest: snapshot.digest });
    expect(servers).toHaveLength(1);
    const assigned = await createAssignedMcpTools({ gateway: f.gateway,
      gatewayPublicId: new URL(servers[0].url).pathname.split("/").at(-1)!, bearerToken: servers[0].token! });
    const found = await assigned.execute({ tool: "corpforge_search_assigned_tools", arguments: { query: "browser navigate" } }) as { tools: Array<{ name: string }> };
    expect(found.tools.map(tool => tool.name).join(" ")).toContain("browser_navigate");
  }, 30000);

  it("records a refusal before acting with the browser's own code, so a recovery run may repeat it", async () => {
    const f = await fixture();
    await expect(f.call("browser_click", { selector: "a" }))
      .rejects.toMatchObject({ status: 409, reasonCode: "local_browser_not_open" });
    const [row] = await db.select().from(toolInvocations).where(eq(toolInvocations.runId, f.run.id));
    expect(row).toMatchObject({ status: "failed", errorCode: "local_browser_not_open" });
    expect(f.launched).toHaveLength(0);
  }, 30000);

  it("runs a repeated browser action again instead of replaying the earlier result", async () => {
    const f = await fixture();
    // MCP clients send no idempotency key; repeating a browser step is a new action.
    const callWithoutKey = (name: string, parameters: unknown) => {
      const tool = f.tools.find(t => t.upstreamToolName === name)!;
      return f.gateway.executeTool({ sessionToken: f.sessionToken, tool: tool.name, parameters });
    };
    const url = "http://localhost:5173/";
    expect(await callWithoutKey("browser_navigate", { url })).toMatchObject({ status: "completed" });
    expect(await callWithoutKey("browser_navigate", { url })).toMatchObject({ status: "completed" });
    await callWithoutKey("browser_close", {});
    expect(await callWithoutKey("browser_navigate", { url })).toMatchObject({ status: "completed" });
    expect(f.launched).toHaveLength(2);
    expect(f.launched[0].actions).toEqual([`navigate ${url}`, `navigate ${url}`]);
    expect(f.launched[1].actions).toEqual([`navigate ${url}`]);
  }, 30000);

  it("keeps the saved profile's sign-ins encrypted on disk and starts the sign-in window and runs from them", async () => {
    const f = await fixture({ profile: "saved" });
    const connection = await toolAccessService(db).getConnection(f.connected.connectionId, f.company.id);
    expect(connection.config).toMatchObject({ methodConfig: { profile: "saved" } });
    expect(await localBrowserWindowState(connection)).toEqual({
      profile: "saved", sharing: "parallel", exclusiveSites: { listed: [], detected: [] }, window: { state: "closed" },
    });

    await f.call("browser_navigate", { url: "http://localhost:5173/" });
    f.launched[0].setCookie({ name: "sid", value: "secret-session-value", domain: "localhost" });
    await f.call("browser_close", {});
    const file = await readFile(path.join(localBrowserProfileDirectory(connection.id), "corpforge-session.enc"), "utf8");
    expect(file).not.toContain("secret-session-value");

    expect(await openLocalBrowserWindow({ connection, userId: actor.actorId, deploymentExposure: "private" }))
      .toMatchObject({ profile: "saved", window: { state: "person" } });
    expect(f.launched[1].input).toMatchObject({ headless: false });
    expect(f.launched[1].input.storageState?.cookies.map(cookie => cookie.value)).toEqual(["secret-session-value"]);
    // Runs share the saved profile with the person's window.
    await f.call("browser_navigate", { url: "http://localhost:5173/" });
    expect(f.launched[2].input.storageState?.cookies.map(cookie => cookie.value)).toEqual(["secret-session-value"]);
    expect(await closeLocalBrowserWindow({ connection, deploymentExposure: "private" })).toMatchObject({ closed: true, window: { state: "closed" } });
  }, 30000);

  it("deletes the saved profile and closes its browser when the connection is removed", async () => {
    const f = await fixture({ profile: "saved" });
    const directory = localBrowserProfileDirectory(f.connected.connectionId);
    await mkdir(path.join(directory, "Default", "Network"), { recursive: true });
    await writeFile(path.join(directory, "Default", "Network", "Cookies"), "session");
    await f.call("browser_navigate", { url: "http://localhost:5173/" });
    expect(f.launched[0].closed).toBe(false);

    await toolAccessService(db).archiveConnection(f.connected.connectionId, f.company.id, actor);
    expect(f.launched[0].closed).toBe(true);
    await expect(stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
  }, 30000);

  it("lets a company admin open and close the sign-in window over HTTP and refuses agents, other companies and public deployments", async () => {
    const f = await fixture({ profile: "saved" });
    const id = f.connected.connectionId;
    const path = `/api/companies/${f.company.id}/tools/apps/${id}/local-browser-window`;
    const admin: Express.Request["actor"] = { type: "board", userId: actor.actorId, source: "session", isInstanceAdmin: false,
      companyIds: [f.company.id], memberships: [{ companyId: f.company.id, membershipRole: "admin", status: "active" }] };
    const appFor = (who: Express.Request["actor"], deploymentExposure: "private" | "public" = "private") => {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => { req.actor = who; next(); });
      app.use("/api", toolAccessRoutes(db, { deploymentExposure }));
      app.use(errorHandler);
      return app;
    };

    await request(appFor({ type: "agent", agentId: f.agent.id, companyId: f.company.id, source: "agent_key" })).post(path).send({}).expect(403);
    await request(appFor({ ...admin, companyIds: [randomUUID()], memberships: [] })).post(path).send({}).expect(403);
    await request(appFor(admin, "public")).post(path).send({}).expect(403);
    expect(f.launched).toHaveLength(0);

    const app = appFor(admin);
    expect((await request(app).get(path).expect(200)).body).toEqual({
      profile: "saved", sharing: "parallel", exclusiveSites: { listed: [], detected: [] }, window: { state: "closed" },
    });
    expect((await request(app).post(path).send({}).expect(200)).body).toMatchObject({ profile: "saved", window: { state: "person" } });
    expect(f.launched).toHaveLength(1);
    expect((await request(app).delete(path).expect(200)).body).toMatchObject({ closed: true, window: { state: "closed" } });
    const logged = await db.select({ action: activityLog.action }).from(activityLog)
      .where(and(eq(activityLog.companyId, f.company.id), eq(activityLog.entityId, id)));
    expect(logged.map(row => row.action)).toEqual(expect.arrayContaining([
      "tool_app.local_browser_window_opened", "tool_app.local_browser_window_closed",
    ]));
  }, 30000);

  it("keeps fresh-profile connections out of the sign-in window", async () => {
    const f = await fixture();
    const connection = await toolAccessService(db).getConnection(f.connected.connectionId, f.company.id);
    expect(await localBrowserWindowState(connection)).toEqual({ profile: "fresh", window: { state: "closed" } });
    await expect(openLocalBrowserWindow({ connection, userId: actor.actorId, deploymentExposure: "private" }))
      .rejects.toMatchObject({ status: 409 });
    await expect(openLocalBrowserWindow({ connection, userId: actor.actorId, deploymentExposure: "public" }))
      .rejects.toMatchObject({ status: 403 });
    expect(f.launched).toHaveLength(0);
  }, 30000);

  it("comments and wakes the waiting agent when a handed-over window closes, and leaves a finished task alone", async () => {
    const f = await fixture();
    const wakeup = vi.fn(async () => null);
    const owner = { companyId: f.company.id, agentId: f.agent.id, runId: f.run.id, issueId: f.issue.id };
    await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, f.issue.id));
    await wakeAfterLocalBrowserHandover(db, { wakeup } as never, { owner, message: "Sign in.", url: "http://127.0.0.1:3998/login", reason: "closed" });

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, f.issue.id));
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({ authorType: "system" });
    expect(comments[0].body).toContain("The person closed the browser window you handed over");
    expect(wakeup).toHaveBeenCalledWith(f.agent.id, expect.objectContaining({
      reason: "issue_commented",
      payload: expect.objectContaining({ issueId: f.issue.id, commentId: comments[0].id }),
      issueStateGuard: { statuses: ["in_progress", "in_review"], assigneeAgentId: f.agent.id },
    }));

    wakeup.mockClear();
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, f.issue.id));
    await wakeAfterLocalBrowserHandover(db, { wakeup } as never, { owner, message: "Read it.", url: "", reason: "timed_out" });
    expect(wakeup).not.toHaveBeenCalled();
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, f.issue.id))).toHaveLength(1);
  }, 30000);

  it("comments and wakes an agent waiting for a busy site once it is free, and leaves a reassigned task alone", async () => {
    const f = await fixture();
    const wakeup = vi.fn(async () => null);
    const owner = { companyId: f.company.id, agentId: f.agent.id, runId: f.run.id, issueId: f.issue.id };
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, f.issue.id));
    await wakeWhenLocalBrowserFree(db, { wakeup } as never, { owner, site: "bank.test" });

    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, f.issue.id));
    expect(comments).toHaveLength(1);
    expect(comments[0].body).toContain("bank.test is free in the saved browser profile now");
    expect(wakeup).toHaveBeenCalledWith(f.agent.id, expect.objectContaining({
      idempotencyKey: `local-browser-free:${f.run.id}:bank.test`,
      issueStateGuard: { statuses: ["todo", "in_progress", "in_review", "blocked"], assigneeAgentId: f.agent.id },
    }));

    wakeup.mockClear();
    await db.update(issues).set({ assigneeAgentId: null }).where(eq(issues.id, f.issue.id));
    await wakeWhenLocalBrowserFree(db, { wakeup } as never, { owner, site: null });
    expect(wakeup).not.toHaveBeenCalled();
  }, 30000);

  it("refuses every action on a public deployment before starting a browser", async () => {
    const f = await fixture({ deploymentExposure: "public" });
    await expect(f.call("browser_navigate", { url: "https://example.com" })).rejects.toThrow("public deployment");
    expect(f.launched).toHaveLength(0);
  }, 30000);
});
