export function shouldLoadWorkingDirectoryEnv(input: {
  cwdEnvExists: boolean;
  isCrewforgeEnvFile: boolean;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const env = input.env ?? process.env;
  return env.CREWFORGE_DISABLE_CWD_ENV_FILE !== "true"
    && input.cwdEnvExists
    && !input.isCrewforgeEnvFile;
}
