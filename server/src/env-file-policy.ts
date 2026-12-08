export function shouldLoadWorkingDirectoryEnv(input: {
  cwdEnvExists: boolean;
  isCorpForgeEnvFile: boolean;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const env = input.env ?? process.env;
  return env.CORPFORGE_DISABLE_CWD_ENV_FILE !== "true"
    && input.cwdEnvExists
    && !input.isCorpForgeEnvFile;
}
