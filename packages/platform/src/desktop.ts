import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isWindows } from "./process.ts";

function assertExistingDir(dir: string): string {
  const resolved = path.resolve(dir);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`folder not found: ${dir}`);
  }
  return resolved;
}

/** Open a folder in the OS file manager. Caller must pass a path this process already trusts. */
export function openPath(dir: string): void {
  const resolved = assertExistingDir(dir);
  if (isWindows()) {
    spawn("explorer.exe", [resolved], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    return;
  }
  if (process.platform === "darwin") {
    spawn("open", [resolved], { detached: true, stdio: "ignore" }).unref();
    return;
  }
  spawn("xdg-open", [resolved], { detached: true, stdio: "ignore" }).unref();
}

function collectStdout(child: ReturnType<typeof spawn>): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = "";
    let err = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      err += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code && code !== 0 && !out.trim()) {
        reject(new Error(err.trim() || `folder picker exited ${code}`));
        return;
      }
      resolve(out.trim());
    });
  });
}

/** Native folder picker. Returns undefined when the user cancels. */
export async function pickFolder(): Promise<string | undefined> {
  if (isWindows()) {
    const script = [
      "Add-Type -AssemblyName System.Windows.Forms",
      "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog",
      "$dialog.Description = 'Open a folder in InfaixCode'",
      "$dialog.ShowNewFolderButton = $true",
      "if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dialog.SelectedPath) }",
    ].join("; ");
    const child = spawn("powershell.exe", ["-NoProfile", "-STA", "-Command", script], {
      windowsHide: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const selected = await collectStdout(child);
    return selected || undefined;
  }
  if (process.platform === "darwin") {
    const child = spawn("osascript", ["-e", 'POSIX path of (choose folder with prompt "Open a folder in InfaixCode")'], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      const selected = await collectStdout(child);
      return selected || undefined;
    } catch {
      return undefined;
    }
  }
  const child = spawn("zenity", ["--file-selection", "--directory", "--title=Open a folder in InfaixCode"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const selected = await collectStdout(child);
    return selected || undefined;
  } catch {
    return undefined;
  }
}
