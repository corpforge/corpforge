import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { productInputs } from "../../.github/scripts/ci-inputs.mjs";
import { planTasks } from "../../.github/scripts/ci-plan.mjs";

const json = (file) => JSON.parse(readFileSync(new URL(`../../${file}`, import.meta.url), "utf8"));
const plan = (paths) => planTasks({ config: json("turbo.json"), lanes: json(".github/ci-task-matrix.json"), paths });

test("local experiments select no CI work", () => {
  const paths = ["experiments/test-org/workspace/.gitignore", "experiments/test-org/setup.mjs"];
  assert.deepEqual(productInputs(paths), []);
  const result = plan(paths);
  assert.equal(result.forceReason, null);
  assert.deepEqual(Object.values(result.jobs).filter((job) => job.run), []);
});

test("only the top-level experiments folder is excluded", () => {
  const paths = ["server/src/experiments/flag.ts", "experiments/../server/src/index.ts"];
  assert.deepEqual(productInputs(paths), paths);
});
