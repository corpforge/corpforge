import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ensurePiModelConfiguredAndAvailable,
  listPiModels,
  resetPiModelsCacheForTests,
} from "./models.js";

describe("pi models", () => {
  afterEach(() => {
    delete process.env.CREWFORGE_PI_COMMAND;
    resetPiModelsCacheForTests();
  });

  it("returns an empty list when discovery command is unavailable", async () => {
    process.env.CREWFORGE_PI_COMMAND = "__crewforge_missing_pi_command__";
    await expect(listPiModels()).resolves.toEqual([]);
  });

  it("rejects when model is missing", async () => {
    await expect(
      ensurePiModelConfiguredAndAvailable({ model: "" }),
    ).rejects.toThrow("Pi requires `adapterConfig.model`");
  });

  it("rejects when discovery cannot run for configured model", async () => {
    process.env.CREWFORGE_PI_COMMAND = "__crewforge_missing_pi_command__";
    await expect(
      ensurePiModelConfiguredAndAvailable({
        model: "xai/grok-4",
      }),
    ).rejects.toThrow();
  });

  it("does not embed the model catalogue when the configured model is unavailable", async () => {
    const directory = await mkdtemp(join(tmpdir(), "crewforge-pi-models-"));
    // Windows runs a .cmd file, not a script with a "#!" line.
    const windows = process.platform === "win32";
    const command = join(directory, windows ? "pi.cmd" : "pi");
    const modelIds = Array.from({ length: 13 }, (_, index) => `provider/model-${index}`);
    const rows = ["provider  model", ...modelIds.map((id) => id.replace("/", "  "))];
    await writeFile(
      command,
      windows
        ? `@echo off\r\n${rows.map((row) => `echo ${row}`).join("\r\n")}\r\n`
        : `#!/bin/sh\n${rows.map((row) => `printf '${row}\\n'`).join(";\n")}\n`,
    );
    await chmod(command, 0o755);

    try {
      await expect(
        ensurePiModelConfiguredAndAvailable({
          command,
          model: "provider/missing",
        }),
      ).rejects.toMatchObject({
        message:
          "Configured Pi model is unavailable: provider/missing. 13 models are available; list them with `pi --list-models`.",
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
