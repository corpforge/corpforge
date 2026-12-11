import type { UIAdapterModule } from "../types";
import { buildKiroLocalConfig, parseKiroStdoutLine } from "@corpforge/adapter-kiro-local/ui";
import { KiroLocalConfigFields } from "./config-fields";

export const kiroLocalUIAdapter: UIAdapterModule = {
  type: "kiro_local",
  label: "Kiro",
  parseStdoutLine: parseKiroStdoutLine,
  ConfigFields: KiroLocalConfigFields,
  buildAdapterConfig: buildKiroLocalConfig,
};
