import { createHash } from "node:crypto";

import { CORPFORGE_RUNNER_COMPATIBILITY } from "../compatibility.js";
import {
  PRP_PROTOCOL_MIN_VERSION,
  PRP_PROTOCOL_NAME,
  PRP_PROTOCOL_VERSION,
} from "../protocol/replay-contract.js";
import { canonicalCapabilitySemanticCatalog } from "../semantic-tools/catalog.js";

export const CORPFORGE_RUNNER_BUILD_METADATA_SCHEMA =
  "corpforge-runner/build-metadata/v1" as const;
export const CORPFORGE_RUNNER_NATIVE_EXECUTION_SCHEMA =
  "corpforge-runner/native-execution/v1" as const;
export const CORPFORGE_RUNNER_EVAL_INTEGRATION_SCHEMA =
  "corpforge-runner/evals-integration/v1" as const;
export const CORPFORGE_RUNNERD_BUILD_METADATA_SCHEMA =
  "corpforge-runner/runnerd-build-metadata/v1" as const;

export const CORPFORGE_RUNNER_SEMANTIC_CATALOG_SHA256 =
  `sha256:${createHash("sha256")
    .update(canonicalCapabilitySemanticCatalog())
    .digest("hex")}` as const;

/**
 * App-owned release metadata that Evals pins beside every native attempt.
 * Contract versions are independent from package semver so consumers can give
 * a precise mismatch instead of guessing from a package version.
 */
export const CORPFORGE_RUNNER_BUILD_METADATA = Object.freeze({
  schema: CORPFORGE_RUNNER_BUILD_METADATA_SCHEMA,
  package: Object.freeze({
    name: CORPFORGE_RUNNER_COMPATIBILITY.packageName,
    version: CORPFORGE_RUNNER_COMPATIBILITY.packageVersion,
  }),
  contracts: Object.freeze({
    evalIntegration: CORPFORGE_RUNNER_COMPATIBILITY.components.evalIntegration,
    nativeExecution: CORPFORGE_RUNNER_COMPATIBILITY.components.nativeExecution,
    runnerdArtifact: CORPFORGE_RUNNER_COMPATIBILITY.components.runnerdBinary,
    prp: PRP_PROTOCOL_VERSION,
    semanticCatalog: CORPFORGE_RUNNER_COMPATIBILITY.components.catalog,
    harnessDriver: CORPFORGE_RUNNER_COMPATIBILITY.components.harnessDriver,
    controlPlaneAdapter: CORPFORGE_RUNNER_COMPATIBILITY.components.controlPlaneAdapter,
    testkit: CORPFORGE_RUNNER_COMPATIBILITY.components.testkit,
  }),
  prp: Object.freeze({
    name: PRP_PROTOCOL_NAME,
    minimumVersion: PRP_PROTOCOL_MIN_VERSION,
    maximumVersion: PRP_PROTOCOL_VERSION,
  }),
  semanticCatalog: Object.freeze({
    version: CORPFORGE_RUNNER_COMPATIBILITY.components.catalog,
    sha256: CORPFORGE_RUNNER_SEMANTIC_CATALOG_SHA256,
  }),
  runnerd: Object.freeze({
    binaryName: "corpforge-runnerd" as const,
    metadataSchema: CORPFORGE_RUNNERD_BUILD_METADATA_SCHEMA,
    digestAlgorithm: "sha256" as const,
  }),
});

export type CorpforgeRunnerBuildMetadata = typeof CORPFORGE_RUNNER_BUILD_METADATA;
