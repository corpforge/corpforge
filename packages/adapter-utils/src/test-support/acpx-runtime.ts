import type { AcpxEngineExecutorOptions } from "../acpx-engine/execute.js";
import { splitAgentCommandToArgv } from "../acpx-engine/agent-command-argv.js";

type RuntimeFactory = NonNullable<AcpxEngineExecutorOptions["createRuntime"]>;
type RuntimeOptions = Parameters<RuntimeFactory>[0];

/**
 * Use the runtime of another acpx copy, such as the 0.13 line of the runner,
 * with the agent registry that this package builds from acpx 0.12.
 *
 * acpx 0.13 refuses a raw agent command string on Windows and needs argv.
 * CorpForge sends argv only when the acpx it resolves is 0.13 or later (see
 * resolveAgentRegistryOverride), so in production the registry and the runtime
 * always come from the same acpx. A test that mixes the two copies converts the
 * command here, as the 0.13 registry would.
 */
export function withForeignAcpxRuntime(createRuntime: (options: never) => unknown): RuntimeFactory {
  const create = createRuntime as RuntimeFactory;
  if (process.platform !== "win32") return create;
  return (options: RuntimeOptions) => {
    const registry = options.agentRegistry;
    return create({
      ...options,
      agentRegistry: {
        ...registry,
        list: () => registry.list(),
        resolve: (agentName: string) => {
          const command: string | string[] = registry.resolve(agentName);
          return (typeof command === "string" ? splitAgentCommandToArgv(command) : command) as never;
        },
      },
    });
  };
}
