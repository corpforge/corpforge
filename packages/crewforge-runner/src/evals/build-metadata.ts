import { createHash } from "node:crypto";

import { CREWFORGE_RUNNER_COMPATIBILITY } from "../compatibility.js";
import {
  PRP_PROTOCOL_MIN_VERSION,
  PRP_PROTOCOL_NAME,
  PRP_PROTOCOL_VERSION,
} from "../protocol/replay-contract.js";
import { canonicalCapabilitySemanticCatalog } from "../semantic-tools/catalog.js";

export const CREWFORGE_RUNNER_BUILD_METADATA_SCHEMA =
  "crewforge-runner/build-metadata/v1" as const;
export const CREWFORGE_RUNNER_NATIVE_EXECUTION_SCHEMA =
  "crewforge-runner/native-execution/v1" as const;
export const CREWFORGE_RUNNER_EVAL_INTEGRATION_SCHEMA =
  "crewforge-runner/evals-integration/v1" as const;
export const CREWFORGE_RUNNERD_BUILD_METADATA_SCHEMA =
  "crewforge-runner/runnerd-build-metadata/v1" as const;

export const CREWFORGE_RUNNER_SEMANTIC_CATALOG_SHA256 =
  `sha256:${createHash("sha256")
    .update(canonicalCapabilitySemanticCatalog())
    .digest("hex")}` as const;

/**
 * App-owned release metadata that Evals pins beside every native attempt.
 * Contract versions are independent from package semver so consumers can give
 * a precise mismatch instead of guessing from a package version.
 */
export const CREWFORGE_RUNNER_BUILD_METADATA = Object.freeze({
  schema: CREWFORGE_RUNNER_BUILD_METADATA_SCHEMA,
  package: Object.freeze({
    name: CREWFORGE_RUNNER_COMPATIBILITY.packageName,
    version: CREWFORGE_RUNNER_COMPATIBILITY.packageVersion,
  }),
  contracts: Object.freeze({
    evalIntegration: CREWFORGE_RUNNER_COMPATIBILITY.components.evalIntegration,
    nativeExecution: CREWFORGE_RUNNER_COMPATIBILITY.components.nativeExecution,
    runnerdArtifact: CREWFORGE_RUNNER_COMPATIBILITY.components.runnerdBinary,
    prp: PRP_PROTOCOL_VERSION,
    semanticCatalog: CREWFORGE_RUNNER_COMPATIBILITY.components.catalog,
    harnessDriver: CREWFORGE_RUNNER_COMPATIBILITY.components.harnessDriver,
    controlPlaneAdapter: CREWFORGE_RUNNER_COMPATIBILITY.components.controlPlaneAdapter,
    testkit: CREWFORGE_RUNNER_COMPATIBILITY.components.testkit,
  }),
  prp: Object.freeze({
    name: PRP_PROTOCOL_NAME,
    minimumVersion: PRP_PROTOCOL_MIN_VERSION,
    maximumVersion: PRP_PROTOCOL_VERSION,
  }),
  semanticCatalog: Object.freeze({
    version: CREWFORGE_RUNNER_COMPATIBILITY.components.catalog,
    sha256: CREWFORGE_RUNNER_SEMANTIC_CATALOG_SHA256,
  }),
  runnerd: Object.freeze({
    binaryName: "crewforge-runnerd" as const,
    metadataSchema: CREWFORGE_RUNNERD_BUILD_METADATA_SCHEMA,
    digestAlgorithm: "sha256" as const,
  }),
});

export type CrewforgeRunnerBuildMetadata = typeof CREWFORGE_RUNNER_BUILD_METADATA;
