// Open the DemoArc editor, export from the command line, or caption the final audio.
import { spawn } from "node:child_process";
import { access, stat } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { renderWithHyperFrames, startEditorServer } from "./editor-server.ts";
import { exportFileName, recordingName } from "./project.ts";

const usage = "Usage: npm --prefix processing run editor[:render|:captions] -- <project-folder|voiceover.wav> [--no-open]";

function openBrowser(url: string) {
  const [command, args] = process.platform === "darwin" ? ["open", [url]]
    : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  spawn(command, args, { stdio: "ignore", detached: true }).on("error", () => undefined).unref();
}

async function main() {
  const [action, ...rest] = process.argv.slice(2);
  const { positionals, values } = parseArgs({ args: rest, allowPositionals: true, options: { "no-open": { type: "boolean" } } });
  if (positionals.length !== 1 || !["preview", "render", "transcribe"].includes(action) ||
    (values["no-open"] && action !== "preview")) throw new Error(usage);
  const path = resolve(process.env.INIT_CWD ?? process.cwd(), positionals[0]);
  const info = await stat(path);
  if (action === "transcribe") {
    if (!info.isFile() || extname(path).toLowerCase() !== ".wav") throw new Error("Expected the final voiceover.wav");
    const output = join(dirname(path), "voiceover.srt");
    try {
      await access(output);
      throw new Error("voiceover.srt already exists. Rename it before regenerating to preserve caption edits.");
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    }
    const cli = fileURLToPath(new URL("../node_modules/hyperframes/bin/hyperframes.mjs", import.meta.url));
    const child = spawn(process.execPath, [cli, "transcribe", path, "--dir", dirname(path), "--engine", "whisper", "--to", "srt", "--output", output], {
      stdio: "inherit", cwd: dirname(path), env: { ...process.env, HYPERFRAMES_NO_TELEMETRY: "1", DO_NOT_TRACK: "1" },
    });
    process.exitCode = await new Promise<number>((resolveChild, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolveChild(code ?? (signal ? 1 : 0)));
    });
    return;
  }
  if (!info.isDirectory()) throw new Error("Expected a prepared step-5-editor or step-5-story-editor folder");
  await access(join(path, "project.json"));
  if (action === "render") {
    // Export only with the settings saved from the editor.
    const variables = join(path, ".hyperframes", "render-variables.json");
    try {
      await access(variables);
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
      throw new Error("Open the editor and review the settings first; they are saved automatically. Then retry export.");
    }
    const output = join(path, exportFileName(recordingName(path)));
    const controller = new AbortController();
    const stop = () => controller.abort(new Error("Export cancelled"));
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      await renderWithHyperFrames(path, variables, output, (line) => console.log(line), controller.signal);
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
    console.log(`Exported ${output}`);
    return;
  }
  const editor = await startEditorServer(path);
  console.log(`DemoArc editor for ${recordingName(path)}: ${editor.url}`);
  console.log("Press Ctrl+C to close the editor.");
  if (!values["no-open"]) openBrowser(editor.url);
  await new Promise<void>((resolveStop) => {
    process.once("SIGINT", resolveStop);
    process.once("SIGTERM", resolveStop);
  });
  await editor.close();
}

main().catch((error: unknown) => {
  console.error(`Editor failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
