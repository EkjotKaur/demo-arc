// The saved project is authoritative; edits are applied in batches and exports run exclusively.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { compositionHtml } from "./composition.ts";
import { editorPage } from "./editor-page.ts";
import { exportFileName, narrationSignature, normalizeEditorProject, projectVariables, readEditorDraft, readSettings, recordingName,
  type EditorProject, type Settings } from "./project.ts";
import { regenerateVoiceover, type Regenerate } from "./voiceover.ts";

export type Render = (project: string, variablesFile: string, output: string,
  onLog: (line: string) => void, signal: AbortSignal) => Promise<void>;
export type Job = { state: "idle" | "running" | "done" | "failed"; log: string[]; output?: string; error?: string };
const MAX_BODY = 1024 * 1024;
const code = (error: unknown) => error instanceof Error && "code" in error ? error.code : undefined;

export function progressLine(line: string) {
  const text = line.replace(/\x1b\[[0-9;]*[A-Za-z]/gu, "").replace(/^[\s\u2580-\u259F◇]+/u, "").trim();
  return !text || text.startsWith("@hf-") || /hyperframes\.studio|chatting with Framey/iu.test(text) ? undefined : text;
}

export const renderWithHyperFrames: Render = (project, variablesFile, output, onLog, signal) =>
  new Promise((resolveRender, reject) => {
    const cli = fileURLToPath(new URL("../node_modules/hyperframes/bin/hyperframes.mjs", import.meta.url));
    const child = spawn(process.execPath, [cli, "render", project, "--variables-file", variablesFile,
      "--strict-variables", "--no-best-effort", "--output", output], {
      cwd: project, signal, stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, HYPERFRAMES_NO_TELEMETRY: "1", DO_NOT_TRACK: "1" },
    });
    const lines = (chunk: Buffer) => chunk.toString("utf8").split(/\r\n|\r|\n/u)
      .map(progressLine).filter((line) => line !== undefined).forEach(onLog);
    child.stdout.on("data", lines);
    child.stderr.on("data", lines);
    child.once("error", reject);
    child.once("close", (exit, killed) => exit === 0 ? resolveRender()
      : reject(new Error(`Export failed (${killed ?? `exit code ${exit}`})`)));
  });

async function writeAtomic(path: string, text: string) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, text, { flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw Object.assign(new Error("Request body is too large"), { status: 413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown; }
  catch { throw Object.assign(new Error("Expected a JSON request body"), { status: 400 }); }
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

async function sendFile(req: IncomingMessage, res: ServerResponse, file: string, type: string) {
  const { size } = await stat(file);
  const headers = { "Content-Type": type, "Accept-Ranges": "bytes", "Cache-Control": "no-store" };
  let start = 0;
  let end = size - 1;
  if (req.headers.range) {
    const match = /^bytes=(\d*)-(\d*)$/u.exec(req.headers.range);
    if (match && match[1]) {
      start = Number(match[1]);
      if (match[2]) end = Math.min(Number(match[2]), size - 1);
    } else if (match && match[2]) start = Math.max(0, size - Number(match[2]));
    else start = size;
    if (start > end || start >= size) {
      res.writeHead(416, { ...headers, "Content-Range": `bytes */${size}` });
      return res.end();
    }
    res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": end - start + 1 });
  } else res.writeHead(200, { ...headers, "Content-Length": size });
  if (req.method === "HEAD" || size === 0) return res.end();
  createReadStream(file, { start, end }).on("error", () => res.destroy()).pipe(res);
}

export async function startEditorServer(projectPath: string,
  options: { port?: number; render?: Render; regenerate?: Regenerate } = {}) {
  let project = normalizeEditorProject(JSON.parse(await readFile(join(projectPath, "project.json"), "utf8")));
  project.revision ??= 0;
  project.voiceSignature ??= narrationSignature({ ...project,
    captions: project.captions.map((cue) => ({ ...cue, text: cue.originalText ?? cue.text })) });
  if (project.audioFile && !/^voice-[\da-f-]+\.wav$/u.test(project.audioFile)) throw new Error("Invalid project audio file");
  const name = recordingName(projectPath);
  const settingsPath = join(projectPath, ".hyperframes", "render-variables.json");
  let saved: unknown = project.settings;
  if (!saved) {
    try { saved = JSON.parse(await readFile(settingsPath, "utf8")); }
    catch (error) { if (code(error) !== "ENOENT") throw error; }
  }
  let values = readSettings(projectVariables(project), saved ?? {});
  project.settings = values;
  let preview = compositionHtml(project);
  const bundle = async (file: string) => (await build({
    entryPoints: [fileURLToPath(new URL(file, import.meta.url))], bundle: true,
    format: "esm", platform: "browser", target: "es2022", write: false, legalComments: "eof",
  })).outputFiles[0].text;
  const [app, animation] = await Promise.all([bundle("./editor-app.ts"), bundle("./animation.ts")]);
  // Upgrade already-prepared projects too; never require another video transcode for code changes.
  await writeAtomic(join(projectPath, "animation.js"), animation);
  await writeAtomic(join(projectPath, "index.html"), preview);
  const shutdown = new AbortController();
  let exportState: Job = { state: "idle", log: [] };
  let voiceState: Job = { state: "idle", log: [] };
  let exportJob: Promise<void> | undefined;
  let voiceJob: Promise<void> | undefined;
  let applying = false;
  let port = 0;
  const busy = () => applying || exportState.state === "running" || voiceState.state === "running";
  const state = () => ({ name, project, variables: projectVariables(project), values, export: exportState,
    voice: voiceState, voiceDirty: project.voiceSignature !== narrationSignature(project), exportFile: exportFileName(name) });

  async function materialize(next: EditorProject, settings: Settings) {
    await mkdir(join(projectPath, ".hyperframes"), { recursive: true });
    await writeAtomic(join(projectPath, "index.html"), compositionHtml(next));
    await writeAtomic(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
  }
  async function persist(next: EditorProject, settings: Settings) {
    next = { ...next, settings };
    try {
      await materialize(next, settings);
      // Commit last: a restart can always rebuild derived HTML/settings from this file.
      await writeAtomic(join(projectPath, "project.json"), `${JSON.stringify(next, null, 2)}\n`);
    } catch (error) {
      await materialize(project, values);
      throw error;
    }
    project = next;
    values = settings;
    preview = compositionHtml(project);
  }
  function startExport() {
    exportState = { state: "running", log: [] };
    const id = randomUUID();
    const snapshot = join(projectPath, ".hyperframes", `export-${id}.json`);
    const draft = join(projectPath, `.export-${id}.mp4`);
    const output = join(projectPath, exportFileName(name));
    exportJob = (async () => {
      try {
        await materialize(project, values);
        await writeAtomic(snapshot, JSON.stringify(values));
        await (options.render ?? renderWithHyperFrames)(projectPath, snapshot, draft,
          (line) => { exportState.log = [...exportState.log, line].slice(-20); }, shutdown.signal);
        await rename(draft, output);
        exportState = { ...exportState, state: "done", output };
      } catch (error) {
        exportState = { ...exportState, state: "failed", error: error instanceof Error ? error.message : String(error) };
      } finally {
        await rm(draft, { force: true }).catch(() => undefined);
        await rm(snapshot, { force: true }).catch(() => undefined);
      }
    })();
  }
  function startVoice() {
    voiceState = { state: "running", log: ["Preparing Amazon Polly narration..."] };
    const audioFile = `voice-${randomUUID()}.wav`;
    const output = join(projectPath, "assets", audioFile);
    voiceJob = (async () => {
      try {
        const { failures, ...next } = await (options.regenerate ?? regenerateVoiceover)(structuredClone(project), output,
          (line) => { voiceState.log = [...voiceState.log, line].slice(-20); }, shutdown.signal);
        await persist({ ...next, audioFile, revision: (project.revision ?? 0) + 1 }, values);
        voiceState = failures?.length
          ? { ...voiceState, state: "failed", error: `Other changed captions were updated. Not updated:\n${failures.join("\n")}` }
          : { ...voiceState, state: "done" };
      } catch (error) {
        await rm(output, { force: true }).catch(() => undefined);
        voiceState = { ...voiceState, state: "failed", error: error instanceof Error ? error.message : String(error) };
      }
    })();
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const host = req.headers.host ?? "";
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return sendJson(res, 403, { error: "Forbidden host" });
    const url = new URL(req.url ?? "/", `http://${host}`);
    const method = req.method ?? "GET";
    if (method !== "GET" && method !== "HEAD" && req.headers.origin !== `http://${host}`) {
      return sendJson(res, 403, { error: "Forbidden origin" });
    }
    const text = (type: string, content: string) => {
      res.writeHead(200, { "Content-Type": `${type}; charset=utf-8`, "Cache-Control": "no-store" });
      res.end(content);
    };
    if (method === "GET" && url.pathname === "/") return text("text/html", editorPage(name));
    if (method === "GET" && url.pathname === "/app.js") return text("text/javascript", app);
    if (method === "GET" && url.pathname === "/project/index.html") return text("text/html", preview);
    if (method === "GET" && url.pathname === "/project/animation.js") return text("text/javascript", animation);
    if (method === "GET" && url.pathname === "/api/state") return sendJson(res, 200, state());
    if (method === "GET" && url.pathname === "/api/export") return sendJson(res, 200, exportState);
    if (method === "GET" && url.pathname === "/api/voice") return sendJson(res, 200, voiceState);
    const media = url.pathname.slice("/project/assets/".length);
    const storyAsset = /^story-([1-9]\d*)\.(mp4|wav)$/u.exec(media);
    const isStoryAsset = storyAsset && Number(storyAsset[1]) <= (project.storyTimeline?.scenes.length ?? 0);
    if (["GET", "HEAD"].includes(method) && url.pathname.startsWith("/project/assets/") &&
      (media === "screen.mp4" || media === "voiceover.wav" || media === project.audioFile || isStoryAsset)) {
      return sendFile(req, res, join(projectPath, "assets", media), media.endsWith(".mp4") ? "video/mp4" : "audio/wav");
    }
    if (method === "PUT" && url.pathname === "/api/apply") {
      if (busy()) return sendJson(res, 409, { error: "Another operation is running. Please wait." });
      applying = true;
      try {
        let draft;
        try { draft = readEditorDraft(project, await readBody(req)); }
        catch (error) {
          const status = error instanceof Error && "status" in error ? Number(error.status) : 400;
          return sendJson(res, status, { error: error instanceof Error ? error.message : String(error) });
        }
        await persist(draft.project, draft.values);
        return sendJson(res, 200, state());
      } finally { applying = false; }
    }
    if (method === "POST" && ["/api/export", "/api/voice"].includes(url.pathname)) {
      if (busy()) return sendJson(res, 409, { error: "Another operation is running. Please wait." });
      if (url.pathname === "/api/voice") {
        if (!project.captions.length) return sendJson(res, 400, { error: "Add final-audio captions before regenerating voice." });
        startVoice();
        return sendJson(res, 202, voiceState);
      }
      startExport();
      return sendJson(res, 202, exportState);
    }
    return sendJson(res, 404, { error: "Not found" });
  }
  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (res.headersSent) res.destroy();
      else sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
    });
  });
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", resolveListen);
  });
  port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/`,
    async close() {
      shutdown.abort(new Error("Editor closed"));
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      await Promise.all([exportJob, voiceJob]);
    },
  };
}
