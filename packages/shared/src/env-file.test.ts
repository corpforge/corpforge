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
      "export CORPFORGE_HOME = '/old path'  # managed path",
      "CORPFORGE_DUPLICATE=stale",
      'CORPFORGE_DUPLICATE="current"',
      "TRAILING=untouched",
      "",
    ].join("\r\n");

    const updated = updateEnvFileContents(
      original,
      {
        CORPFORGE_HOME: "/new path",
        CORPFORGE_DUPLICATE: "current",
        CORPFORGE_WORKTREE_COLOR: "#439edb",
      },
      { valueEncoding: "minimal" },
    );

    expect(updated).toBe([
      "# operator comment",
      "UNKNOWN='keep this encoding'",
      "",
      'export CORPFORGE_HOME = "/new path"  # managed path',
      "CORPFORGE_DUPLICATE=current",
      'CORPFORGE_DUPLICATE="current"',
      "TRAILING=untouched",
      'CORPFORGE_WORKTREE_COLOR="#439edb"',
      "",
    ].join("\r\n"));
    expect(updated.replaceAll("\r\n", "")).not.toContain("\n");
  });

  it("uses JSON encoding for changed values without re-encoding current assignments", () => {
    const original = [
      "CORPFORGE_CURRENT=plain-value",
      "CORPFORGE_CHANGED=old",
      "UNKNOWN=\"operator value\"",
      "",
    ].join("\n");

    expect(
      updateEnvFileContents(
        original,
        {
          CORPFORGE_CURRENT: "plain-value",
          CORPFORGE_CHANGED: "new",
          CORPFORGE_ADDED: "added",
        },
        { valueEncoding: "json" },
      ),
    ).toBe([
      "CORPFORGE_CURRENT=plain-value",
      'CORPFORGE_CHANGED="new"',
      'UNKNOWN="operator value"',
      'CORPFORGE_ADDED="added"',
      "",
    ].join("\n"));
  });

  it("does not treat an unquoted dotenv comment as the managed value", () => {
    expect(
      updateEnvFileContents(
        ["CORPFORGE_COLOR=#439edb", "CORPFORGE_HOME=old# keep this comment"].join("\n"),
        {
          CORPFORGE_COLOR: "#439edb",
          CORPFORGE_HOME: "new",
        },
        { valueEncoding: "minimal" },
      ),
    ).toBe(
      ['CORPFORGE_COLOR="#439edb"#439edb', "CORPFORGE_HOME=new# keep this comment"].join("\n"),
    );
  });

  it("is a no-op when every managed duplicate is already current", () => {
    const original = [
      "export CORPFORGE_HOME = '/same path' # first",
      'CORPFORGE_HOME="/same path"',
      "UNKNOWN=value",
    ].join("\n");

    expect(updateEnvFileContents(original, { CORPFORGE_HOME: "/same path" })).toBe(original);
  });
});
