import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PREFIX = "dom2mcp-cdp-";

/** Creates a temporary browser profile whose name carries the id of the owning process. */
export function createProfileDir(tmpDir: string = os.tmpdir()): string {
  return fs.mkdtempSync(path.join(tmpDir, `${PREFIX}${process.pid}-`));
}

export function removeProfileDir(dir: string): void {
  try {
    // Windows keeps files locked for a moment after the browser exits.
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // Left for removeStaleProfiles() of a later run.
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Removes profiles whose owner was killed before it could clean up. */
export function removeStaleProfiles(tmpDir: string = os.tmpdir()): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(tmpDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const pid = Number(/^dom2mcp-cdp-(\d+)-/.exec(entry.name)?.[1]);
    if (!entry.isDirectory() || !pid || isProcessAlive(pid)) continue;
    removeProfileDir(path.join(tmpDir, entry.name));
  }
}
