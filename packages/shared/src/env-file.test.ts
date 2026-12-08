import { describe, expect, it } from "vitest";
import { encodeEnvValue, updateEnvFileContents } from "./env-file.js";

describe("env file editor", () => {
  it("pins minimal and JSON value encoding", () => {
    expect(encodeEnvValue("plain-value", "minimal")).toBe("plain-value");
    expect(encodeEnvValue("#439edb", "minimal")).toBe('"#439edb"');
    expect(encodeEnvValue("plain-value", "json")).toBe('"plain-value"');
  });

  it("preserves unrelated content and CRLF while updating every stale duplicate", () => {
    const original = [
      "# operator comment",
      "UNKNOWN='keep this encoding'",
      "",
      "export CREWFORGE_HOME = '/old path'  # managed path",
      "CREWFORGE_DUPLICATE=stale",
      'CREWFORGE_DUPLICATE="current"',
      "TRAILING=untouched",
      "",
    ].join("\r\n");

    const updated = updateEnvFileContents(
      original,
      {
        CREWFORGE_HOME: "/new path",
        CREWFORGE_DUPLICATE: "current",
        CREWFORGE_WORKTREE_COLOR: "#439edb",
      },
      { valueEncoding: "minimal" },
    );

    expect(updated).toBe([
      "# operator comment",
      "UNKNOWN='keep this encoding'",
      "",
      'export CREWFORGE_HOME = "/new path"  # managed path',
      "CREWFORGE_DUPLICATE=current",
      'CREWFORGE_DUPLICATE="current"',
      "TRAILING=untouched",
      'CREWFORGE_WORKTREE_COLOR="#439edb"',
      "",
    ].join("\r\n"));
    expect(updated.replaceAll("\r\n", "")).not.toContain("\n");
  });

  it("uses JSON encoding for changed values without re-encoding current assignments", () => {
    const original = [
      "CREWFORGE_CURRENT=plain-value",
      "CREWFORGE_CHANGED=old",
      "UNKNOWN=\"operator value\"",
      "",
    ].join("\n");

    expect(
      updateEnvFileContents(
        original,
        {
          CREWFORGE_CURRENT: "plain-value",
          CREWFORGE_CHANGED: "new",
          CREWFORGE_ADDED: "added",
        },
        { valueEncoding: "json" },
      ),
    ).toBe([
      "CREWFORGE_CURRENT=plain-value",
      'CREWFORGE_CHANGED="new"',
      'UNKNOWN="operator value"',
      'CREWFORGE_ADDED="added"',
      "",
    ].join("\n"));
  });

  it("does not treat an unquoted dotenv comment as the managed value", () => {
    expect(
      updateEnvFileContents(
        ["CREWFORGE_COLOR=#439edb", "CREWFORGE_HOME=old# keep this comment"].join("\n"),
        {
          CREWFORGE_COLOR: "#439edb",
          CREWFORGE_HOME: "new",
        },
        { valueEncoding: "minimal" },
      ),
    ).toBe(
      ['CREWFORGE_COLOR="#439edb"#439edb', "CREWFORGE_HOME=new# keep this comment"].join("\n"),
    );
  });

  it("is a no-op when every managed duplicate is already current", () => {
    const original = [
      "export CREWFORGE_HOME = '/same path' # first",
      'CREWFORGE_HOME="/same path"',
      "UNKNOWN=value",
    ].join("\n");

    expect(updateEnvFileContents(original, { CREWFORGE_HOME: "/same path" })).toBe(original);
  });
});
