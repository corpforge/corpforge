import { describe, expect, it } from "vitest";
import { ASSIGNED_MCP_SERVER_NAME, boundedMcpToolName, portableMcpToolName, resolveMcpToolName } from "./mcp-tool-names.js";

describe("provider MCP name budget", () => {
  it("keeps short names compatible", () => {
    expect(boundedMcpToolName("mcp.drive-12345678:read-file", ["connection", "read_file"]))
      .toBe("mcp.drive-12345678:read-file");
  });
  it("bounds the complete provider name and retains unique, stable aliases", () => {
    const name = `mcp.app-gallery-posthog-${"a".repeat(40)}-cb60822c:file-download-batch-exports-count-rows-create`;
    const first = boundedMcpToolName(name, ["connection-one", "file_download_batch_exports_count_rows_create"]);
    expect(`mcp__${ASSIGNED_MCP_SERVER_NAME}__${first}`.length).toBeLessThanOrEqual(128);
    expect(first).toContain("file-download");
    expect(boundedMcpToolName(name, ["connection-one", "file_download_batch_exports_count_rows_create"])).toBe(first);
    expect(boundedMcpToolName(name, ["connection-two", "file_download_batch_exports_count_rows_create"])).not.toBe(first);
  });
});

describe("portable MCP tool names", () => {
  const name = `mcp.app-gallery-${"obsidian-".repeat(6)}899cbb82:read-note`;

  it("keeps a name that already fits", () => {
    expect(portableMcpToolName("read_note-2", 41)).toBe("read_note-2");
  });

  it.each([24, 41, 128])("fits %i characters with a readable, stable and distinct name", (maxLength) => {
    const portable = portableMcpToolName(name, maxLength);
    expect(portable).toMatch(/^read-note-[a-f0-9]{12}$/);
    expect(portable.length).toBeLessThanOrEqual(maxLength);
    expect(portableMcpToolName(name, maxLength)).toBe(portable);
    expect(portableMcpToolName(name.replace("899cbb82", "899cbb83"), maxLength)).not.toBe(portable);
  });

  it("bounds a long action and replaces unsupported characters", () => {
    const portable = portableMcpToolName(`mcp.app:${"létter.".repeat(20)}`, 41);
    expect(portable).toMatch(/^[A-Za-z0-9_-]{1,41}$/);
  });

  it("resolves a portable name to the complete one and leaves an unknown name alone", () => {
    const names = [name, "plain_tool"];
    expect(resolveMcpToolName(names, portableMcpToolName(name, 41), 41)).toBe(name);
    expect(resolveMcpToolName(names, name, 41)).toBe(name);
    expect(resolveMcpToolName(names, "plain_tool", 41)).toBe("plain_tool");
    expect(resolveMcpToolName(names, "read-note", 41)).toBe("read-note");
  });

  it("reports a portable name that two tools share", () => {
    const portable = portableMcpToolName(name, 41);
    expect(resolveMcpToolName([name, portable], portable, 41)).toBeNull();
    expect(resolveMcpToolName([name, name], portable, 41)).toBe(name);
  });
});
