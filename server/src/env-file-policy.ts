export function shouldLoadWorkingDirectoryEnv(input: {
  cwdEnvExists: boolean;
  isCorpforgeEnvFile: boolean;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const env = input.env ?? process.env;
  return env.CORPFORGE_DISABLE_CWD_ENV_FILE !== "true"
    && input.cwdEnvExists
    && !input.isCorpforgeEnvFile;
}
