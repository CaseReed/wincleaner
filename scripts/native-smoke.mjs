import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

if (process.platform !== "win32") {
  throw new Error("Native smoke requires Windows and the WebView2 runtime.");
}
const root = fileURLToPath(new URL("../", import.meta.url));

function run(command, args, timeout) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: "inherit", windowsHide: true });
    const timer = timeout && setTimeout(() => {
      // Only the process created here is terminated; never a name-based kill.
      child.kill();
      reject(new Error("Native smoke exceeded its timeout; inspect the logged sandbox path for leftovers."));
    }, timeout);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`${path.basename(command)} exited with ${code}`));
    });
  });
}

// Pin the build directory so CARGO_TARGET_DIR cannot make us launch an old
// executable from a different checkout or a previous build.
await run("cargo", ["build", "--manifest-path", "src-tauri/Cargo.toml", "--target-dir", "src-tauri/target", "--bin", "native-smoke", "--features", "native-smoke"]);
await run(path.join(root, "src-tauri", "target", "debug", "native-smoke.exe"), [], 90_000);
