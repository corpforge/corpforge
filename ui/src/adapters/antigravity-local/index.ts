import type { UIAdapterModule } from "../types";
import { buildAntigravityLocalConfig, parseAntigravityStdoutLine } from "@corpforge/adapter-antigravity-local/ui";
import { AntigravityLocalConfigFields } from "./config-fields";

export const antigravityLocalUIAdapter: UIAdapterModule = {
  type: "antigravity_local",
  label: "Antigravity CLI",
  parseStdoutLine: parseAntigravityStdoutLine,
  ConfigFields: AntigravityLocalConfigFields,
  buildAdapterConfig: buildAntigravityLocalConfig,
};
