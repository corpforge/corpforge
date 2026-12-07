import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  bootstrapDevRunnerWorktreeEnv,
  applyEmptyWorktreeSigningSecrets,
  isWorktreeSeedPending,
  isLinkedGitWorktreeCheckout,
  resolveWorktreeEnvFilePath,
} from "../dev-runner-worktree.ts";

const tempRoots = new Set<string>();

afterEach(() => {
  for (const root of tempRoots) {
    fs.rmSync(root, { recursive: true, force: true });
  }
  tempRoots.clear();
});

function createTempRoot(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.add(root);
  return root;
}

describe("dev-runner worktree env bootstrap", () => {
  it("uses saved empty-instance signing keys instead of inherited source keys", () => {
    const root = createTempRoot("crewforge-empty-signing-keys-");
    fs.mkdirSync(path.join(root, ".crewforge"));
    fs.writeFileSync(path.join(root, ".git"), "gitdir: /tmp/crewforge/.git/worktrees/empty\n");
    fs.writeFileSync(path.join(root, ".crewforge", "seed-empty"), "explicitly empty\n");
    fs.writeFileSync(resolveWorktreeEnvFilePath(root), 'CREWFORGE_AGENT_JWT_SECRET="fresh-jwt"\nCREWFORGE_TOOL_ACTION_SIGNING_SECRET="fresh-actions"\n');
    const env = { CREWFORGE_AGENT_JWT_SECRET: "source-jwt", CREWFORGE_TOOL_ACTION_SIGNING_SECRET: "source-actions", BETTER_AUTH_SECRET: "source-auth" };
    bootstrapDevRunnerWorktreeEnv(root, env);
    expect(env).toMatchObject({ CREWFORGE_AGENT_JWT_SECRET: "fresh-jwt", CREWFORGE_TOOL_ACTION_SIGNING_SECRET: "fresh-actions", BETTER_AUTH_SECRET: "fresh-jwt" });
    fs.writeFileSync(resolveWorktreeEnvFilePath(root), 'CREWFORGE_AGENT_JWT_SECRET="fresh-jwt"\n');
    expect(() => applyEmptyWorktreeSigningSecrets(root, env)).toThrow("missing its saved CREWFORGE_TOOL_ACTION_SIGNING_SECRET");
  });
  it("guards seed-pending worktrees until a seed-complete marker exists", () => {
    const root = createTempRoot("crewforge-dev-runner-seed-pending-");
    fs.mkdirSync(path.join(root, ".crewforge"), { recursive: true });
    fs.writeFileSync(path.join(root, ".crewforge", "seed-pending"), "{}\n", "utf8");

    expect(isWorktreeSeedPending(root)).toBe(true);

    fs.writeFileSync(path.join(root, ".crewforge", "seed-complete"), "{}\n", "utf8");
    expect(isWorktreeSeedPending(root)).toBe(false);
  });

  it("guards every manifest state except a complete verified manifest", () => {
    const root = createTempRoot("crewforge-dev-runner-seed-manifest-");
    const manifestPath = path.join(root, ".crewforge", "seed-manifest.json");
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(manifestPath, JSON.stringify({ version: 2, state: "failed" }), "utf8");
    expect(isWorktreeSeedPending(root)).toBe(true);

    fs.writeFileSync(manifestPath, JSON.stringify({ version: 2, state: "verified" }), "utf8");
    expect(isWorktreeSeedPending(root)).toBe(true);

    fs.writeFileSync(manifestPath, JSON.stringify({
      version: 2,
      source: { instanceId: "source", configPath: "/source/config.json" },
      snapshotAt: "2026-08-18T00:00:00.000Z",
      seedMode: "minimal",
      migrationRevision: "0001",
      targetInstanceId: "target",
      phase: "complete",
      state: "verified",
      attemptId: "attempt",
      startedAt: "2026-08-18T00:00:00.000Z",
      finishedAt: "2026-08-18T00:01:00.000Z",
      diagnostics: [{ phase: "complete", status: "succeeded", at: "2026-08-18T00:01:00.000Z" }],
    }), "utf8");
    expect(isWorktreeSeedPending(root)).toBe(false);

    fs.writeFileSync(manifestPath, "not-json", "utf8");
    expect(isWorktreeSeedPending(root)).toBe(true);
  });

  it("detects linked git worktrees from .git files", () => {
    const root = createTempRoot("crewforge-dev-runner-worktree-");
    fs.writeFileSync(path.join(root, ".git"), "gitdir: /tmp/crewforge/.git/worktrees/feature\n", "utf8");

    expect(isLinkedGitWorktreeCheckout(root)).toBe(true);
  });

  it("loads repo-local Crewforge env for initialized worktrees without overriding explicit env", () => {
    const root = createTempRoot("crewforge-dev-runner-worktree-env-");
    fs.mkdirSync(path.join(root, ".crewforge"), { recursive: true });
    fs.writeFileSync(path.join(root, ".git"), "gitdir: /tmp/crewforge/.git/worktrees/feature\n", "utf8");
    fs.writeFileSync(
      resolveWorktreeEnvFilePath(root),
      [
        "CREWFORGE_HOME=/tmp/crewforge-worktrees",
        "CREWFORGE_INSTANCE_ID=feature-worktree",
        "CREWFORGE_IN_WORKTREE=true",
        "CREWFORGE_WORKTREE_NAME=feature-worktree",
        "CREWFORGE_OPTIONAL= # comment-only value",
        "",
      ].join("\n"),
      "utf8",
    );

    const env: NodeJS.ProcessEnv = {
      CREWFORGE_INSTANCE_ID: "already-set",
    };
    const result = bootstrapDevRunnerWorktreeEnv(root, env);

    expect(result).toEqual({
      envPath: resolveWorktreeEnvFilePath(root),
      missingEnv: false,
    });
    expect(env.CREWFORGE_HOME).toBe("/tmp/crewforge-worktrees");
    expect(env.CREWFORGE_INSTANCE_ID).toBe("already-set");
    expect(env.CREWFORGE_IN_WORKTREE).toBe("true");
    expect(env.CREWFORGE_OPTIONAL).toBe("");
  });

  it("repairs stale migrated config paths before loading worktree env", () => {
    const root = createTempRoot("crewforge-dev-runner-worktree-migrated-env-");
    const localConfigPath = path.join(root, ".crewforge", "config.json");
    const worktreesDir = path.join(root, ".crewforge-worktrees");
    fs.mkdirSync(path.dirname(localConfigPath), { recursive: true });
    fs.writeFileSync(path.join(root, ".git"), "gitdir: /tmp/crewforge/.git/worktrees/feature\n", "utf8");
    fs.writeFileSync(localConfigPath, "{}\n", "utf8");
    fs.writeFileSync(
      resolveWorktreeEnvFilePath(root),
      [
        "CREWFORGE_HOME=/old/home/.crewforge-worktrees",
        "CREWFORGE_INSTANCE_ID=feature-worktree",
        "CREWFORGE_CONFIG=/old/home/crewforge/.crewforge/worktrees/feature/.crewforge/config.json",
        "CREWFORGE_CONTEXT=/old/home/.crewforge-worktrees/context.json",
        "CREWFORGE_IN_WORKTREE=true",
        "CREWFORGE_WORKTREE_NAME=feature-worktree",
        "",
      ].join("\n"),
      "utf8",
    );

    const env: NodeJS.ProcessEnv = {
      CREWFORGE_WORKTREES_DIR: worktreesDir,
    };
    const result = bootstrapDevRunnerWorktreeEnv(root, env);

    expect(result).toEqual({
      envPath: resolveWorktreeEnvFilePath(root),
      missingEnv: false,
    });
    expect(env.CREWFORGE_HOME).toBe(worktreesDir);
    expect(env.CREWFORGE_CONFIG).toBe(localConfigPath);
    expect(env.CREWFORGE_CONTEXT).toBe(path.join(worktreesDir, "context.json"));
    expect(env.CREWFORGE_INSTANCE_ID).toBe("feature-worktree");
  });

  it("reports uninitialized linked worktrees so dev runner can fail fast", () => {
    const root = createTempRoot("crewforge-dev-runner-worktree-missing-");
    fs.writeFileSync(path.join(root, ".git"), "gitdir: /tmp/crewforge/.git/worktrees/feature\n", "utf8");

    expect(bootstrapDevRunnerWorktreeEnv(root, {})).toEqual({
      envPath: resolveWorktreeEnvFilePath(root),
      missingEnv: true,
    });
  });
});
