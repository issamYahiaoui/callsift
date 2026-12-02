// Local semantic-release plugin. Versions stay below 1.0.0 (STANDARDS 4.14), but
// without a previous tag semantic-release starts at 1.0.0, so the Release
// workflow seeds a `v0.0.0` tag on the root commit, locally only. GitHub refuses
// to let the workflow token push a tag whose tree holds different workflow files
// from the default branch, and semantic-release pushes with `--tags`, so this
// step deletes the local seed before anything is pushed.
import { execFileSync } from "node:child_process";

export function prepare(_pluginConfig, { cwd, env, logger }) {
  const seed = env.RELEASE_LOCAL_SEED_TAG;
  if (!seed) return;
  const exists = execFileSync("git", ["tag", "-l", seed], { cwd, encoding: "utf8" }).trim();
  if (!exists) return;
  execFileSync("git", ["tag", "-d", seed], { cwd });
  logger.log("Deleted the local seed tag %s so it is not pushed", seed);
}
