/**
 * Reads a Sapho environment variable (`SAPHO_<SUFFIX>`) with automatic
 * backwards-compatible fallback to the legacy `RESEARCH_MCP_<SUFFIX>` name.
 */
export function getSaphoEnv(suffix: string): string | undefined {
  const sapho = process.env[`SAPHO_${suffix}`];
  if (sapho !== undefined) return sapho;
  return process.env[`RESEARCH_MCP_${suffix}`];
}

export function isSaphoEnvTrue(suffix: string): boolean {
  const val = getSaphoEnv(suffix)?.trim().toLowerCase();
  return val === "1" || val === "true" || val === "yes";
}
