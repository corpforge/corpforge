import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// On Windows, os.homedir() reads USERPROFILE and ignores HOME. A test that only
// sets HOME would write skills and state into the real user profile.
if (process.platform === "win32") {
  const home = mkdtempSync(path.join(os.tmpdir(), "corpforge-test-home-"));
  process.env.USERPROFILE = home;
  process.env.HOME = home;
}
