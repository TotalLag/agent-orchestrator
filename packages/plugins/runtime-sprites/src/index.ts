import type {
  AttachInfo,
  PluginModule,
  Runtime,
  RuntimeCreateConfig,
  RuntimeHandle,
} from "@composio/ao-core";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { access, cp, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SAFE_SESSION_ID = /^[a-zA-Z0-9_-]+$/;
const MAX_OUTPUT_LINES = 1000;
const SPRITE_EXISTS_CACHE = new Map<string, boolean>();
const SPRITE_HTTP_PORT = 8080;
const SPRITE_OPENCODE_BIN = "/.sprite/languages/bun/bin/opencode";
const SPRITE_NODE_BIN = "/.sprite/languages/node/nvm/versions/node/v22.20.0/bin/node";
const SPRITE_OPENCODE_NATIVE_BIN =
  "/.sprite/languages/bun/install/global/node_modules/opencode-linux-x64/.opencode";
const SPRITE_OPENCODE_JS_ENTRY =
  "/.sprite/languages/bun/install/global/node_modules/opencode-ai/bin/opencode";
const SPRITE_OPENCODE_INSTALL_CACHE = new Set<string>();
const SPRITE_WORKSPACE_PATH = "/home/sprite/workspace";
const SPRITE_CLONE_CACHE = new Set<string>();

type UnknownRecord = Record<string, unknown>;

type SpritesClientCtor = new (token: string) => unknown;

interface SpritesModule {
  SpritesClient: SpritesClientCtor;
}

interface SessionState {
  createdAt: number;
  spriteName: string;
  sessionId: string;
  sprite: unknown;
  session: unknown;
  outputLines: string[];
  opencodePassword?: string;
  isOpencodeServe?: boolean;
}

let spritesModulePromise: Promise<SpritesModule> | null = null;

export const manifest = {
  name: "sprites",
  slot: "runtime" as const,
  description: "Runtime plugin: sprites.dev sessions",
  version: "0.1.0",
};

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null;
}

function asFunction(value: unknown): ((...args: unknown[]) => unknown) | null {
  return typeof value === "function" ? (value as (...args: unknown[]) => unknown) : null;
}

async function callMethod(target: unknown, name: string, ...args: unknown[]): Promise<unknown> {
  if (!isRecord(target)) return undefined;
  const fn = asFunction(target[name]);
  if (!fn) return undefined;
  return await fn.apply(target, args);
}

function toText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }

  if (Array.isArray(value)) {
    return value
      .map((item) => toText(item))
      .filter(Boolean)
      .join("\n");
  }

  if (!isRecord(value)) {
    return "";
  }

  const out = ["stdout", "stderr", "output", "data", "message"]
    .map((key) => toText(value[key]))
    .filter(Boolean)
    .join("\n");

  if (out) {
    return out;
  }

  return "";
}

function pushOutputLines(state: SessionState, chunk: string): void {
  if (!chunk.trim()) return;
  const normalized = chunk.replace(/\r\n/g, "\n");
  const lines = normalized
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
  state.outputLines.push(...lines);
  if (state.outputLines.length > MAX_OUTPUT_LINES) {
    state.outputLines = state.outputLines.slice(-MAX_OUTPUT_LINES);
  }
}

function assertValidSessionId(sessionId: string): void {
  if (!SAFE_SESSION_ID.test(sessionId)) {
    throw new Error(`Invalid session ID '${sessionId}'. Use only [a-zA-Z0-9_-].`);
  }
}

function isOpencodeAgent(launchCommand: string): boolean {
  return launchCommand.startsWith("opencode");
}

function extractOpencodePrompt(launchCommand: string): string | undefined {
  const match = launchCommand.match(/^opencode\s+run\s+"(.+)"$/s);
  return match?.[1];
}

function getSpriteUrl(spriteName: string): string {
  const org = process.env["SPRITES_ORG"] || "";
  if (org) {
    return `https://${spriteName}.${org}.sprites.dev`;
  }
  return `https://${spriteName}.sprites.dev`;
}

async function ensureOpenCodeInstalled(spriteName: string, token: string): Promise<void> {
  if (SPRITE_OPENCODE_INSTALL_CACHE.has(spriteName)) {
    return;
  }

  const spriteCliPath =
    process.env["SPRITE_CLI_PATH"] || `${process.env["HOME"]}/.local/bin/sprite`;
  await execFileAsync(
    spriteCliPath,
    ["exec", "-s", spriteName, "--", "bun", "install", "-g", "opencode-ai"],
    {
      env: { ...process.env, SPRITES_TOKEN: token },
      timeout: 60_000,
    },
  );

  SPRITE_OPENCODE_INSTALL_CACHE.add(spriteName);
}

async function ensureRepoCloned(
  spriteName: string,
  repoUrl: string,
  branch: string,
  token: string,
): Promise<void> {
  const cacheKey = `${spriteName}:${repoUrl}:${branch}`;
  if (SPRITE_CLONE_CACHE.has(cacheKey)) {
    return;
  }

  const spriteCliPath =
    process.env["SPRITE_CLI_PATH"] || `${process.env["HOME"]}/.local/bin/sprite`;

  const { stdout: checkOutput } = await execFileAsync(
    spriteCliPath,
    [
      "exec",
      "-s",
      spriteName,
      "--",
      "/bin/sh",
      "-c",
      `test -d ${SPRITE_WORKSPACE_PATH}/.git && echo exists || echo missing`,
    ],
    { env: { ...process.env, SPRITES_TOKEN: token }, timeout: 10_000 },
  ).catch(() => ({ stdout: "missing", stderr: "" }));

  if (checkOutput.trim() === "exists") {
    SPRITE_CLONE_CACHE.add(cacheKey);
    return;
  }

  let cloneUrl = repoUrl;
  if (repoUrl.startsWith("git@")) {
    cloneUrl = repoUrl.replace(/^git@([^:]+):(.+)$/, "https://$1/$2");
  }

  const cloneCommand = `rm -rf ${SPRITE_WORKSPACE_PATH} && git clone ${cloneUrl} ${SPRITE_WORKSPACE_PATH} && cd ${SPRITE_WORKSPACE_PATH} && (git checkout ${branch} 2>/dev/null || git checkout -b ${branch})`;

  await execFileAsync(
    spriteCliPath,
    ["exec", "-s", spriteName, "--", "/bin/sh", "-c", cloneCommand],
    { env: { ...process.env, SPRITES_TOKEN: token }, timeout: 120_000 },
  );

  SPRITE_CLONE_CACHE.add(cacheKey);
}

async function ensureSpriteExists(spriteName: string, token: string): Promise<void> {
  if (SPRITE_EXISTS_CACHE.get(spriteName)) {
    return;
  }

  try {
    const spriteCliPath =
      process.env["SPRITE_CLI_PATH"] || `${process.env["HOME"]}/.local/bin/sprite`;
    const { stdout } = await execFileAsync(spriteCliPath, ["ls"], {
      env: { ...process.env, SPRITES_TOKEN: token },
      timeout: 30_000,
    });

    const lines = stdout.split("\n").filter((line) => line.trim());
    const exists = lines.some(
      (line) =>
        line.trim() === spriteName ||
        line.includes(`\t${spriteName}`) ||
        line.includes(` ${spriteName}`),
    );

    if (!exists) {
      await execFileAsync(spriteCliPath, ["create", spriteName], {
        env: { ...process.env, SPRITES_TOKEN: token },
        timeout: 60_000,
      });
    }

    SPRITE_EXISTS_CACHE.set(spriteName, true);
  } catch (error) {
    throw new Error(
      `Failed to ensure sprite '${spriteName}' exists: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function copyOpenCodeConfigs(destRoot: string): Promise<void> {
  const sourceAndDest = [
    {
      sourcePath: join(homedir(), ".config", "opencode"),
      destinationPath: join(destRoot, ".config", "opencode"),
    },
    {
      sourcePath: join(homedir(), ".opencode"),
      destinationPath: join(destRoot, ".opencode"),
    },
  ];

  for (const { sourcePath, destinationPath } of sourceAndDest) {
    try {
      await access(sourcePath);
    } catch {
      continue;
    }

    try {
      await mkdir(dirname(destinationPath), { recursive: true });
      await cp(sourcePath, destinationPath, { recursive: true, force: true });
    } catch (error) {
      console.warn(
        `Warning: failed to copy OpenCode config '${sourcePath}' to '${destinationPath}': ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

async function copyOpenCodeConfigsToSprite(spriteName: string, token: string): Promise<void> {
  const spriteCliPath =
    process.env["SPRITE_CLI_PATH"] || `${process.env["HOME"]}/.local/bin/sprite`;
  const configDir = join(homedir(), ".config", "opencode");
  const opencodeDir = join(homedir(), ".opencode");

  const essentialFiles = ["opencode.json", "oh-my-opencode.json"];

  try {
    await access(configDir);
    const { stdout: tarball } = await execFileAsync(
      "tar",
      [
        "-C",
        configDir,
        "-czf",
        "-",
        ...essentialFiles.filter((f) => existsSync(join(configDir, f))),
      ],
      { timeout: 30_000, maxBuffer: 1024 * 1024, encoding: "buffer" },
    );
    const encoded = tarball.toString("base64");
    await execFileAsync(
      spriteCliPath,
      [
        "exec",
        "-s",
        spriteName,
        "--",
        "/bin/sh",
        "-c",
        `mkdir -p ~/.config/opencode && echo '${encoded}' | base64 -d | tar -xzf - -C ~/.config/opencode`,
      ],
      { env: { ...process.env, SPRITES_TOKEN: token }, timeout: 30_000 },
    );
  } catch {
    // Config directory doesn't exist or copy failed - non-fatal
  }

  try {
    await access(opencodeDir);
    const { stdout: tarball } = await execFileAsync("tar", ["-C", opencodeDir, "-czf", "-", "."], {
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
      encoding: "buffer",
    });
    const encoded = tarball.toString("base64");
    await execFileAsync(
      spriteCliPath,
      [
        "exec",
        "-s",
        spriteName,
        "--",
        "/bin/sh",
        "-c",
        `mkdir -p ~/.opencode && echo '${encoded}' | base64 -d | tar -xzf - -C ~/.opencode`,
      ],
      { env: { ...process.env, SPRITES_TOKEN: token }, timeout: 30_000 },
    );
  } catch {
    // OpenCode directory doesn't exist or copy failed - non-fatal
  }
}

async function startOpenCodeServe(
  spriteName: string,
  token: string,
  password: string,
): Promise<void> {
  const spriteCliPath =
    process.env["SPRITE_CLI_PATH"] || `${process.env["HOME"]}/.local/bin/sprite`;

  const wrapperScript = `#!/bin/bash
cd ${SPRITE_WORKSPACE_PATH}
export OPENCODE_SERVER_PASSWORD=${password}
exec ${SPRITE_NODE_BIN} ${SPRITE_OPENCODE_JS_ENTRY} serve --port ${SPRITE_HTTP_PORT} --hostname 0.0.0.0
`;

  await execFileAsync(
    spriteCliPath,
    [
      "exec",
      "-s",
      spriteName,
      "--",
      "/bin/sh",
      "-c",
      `cat > /tmp/start_opencode.sh << 'WRAPPER_EOF'\n${wrapperScript}WRAPPER_EOF\nchmod +x /tmp/start_opencode.sh`,
    ],
    { env: { ...process.env, SPRITES_TOKEN: token }, timeout: 10_000 },
  );

  const startCmd = "setsid /tmp/start_opencode.sh </dev/null >/tmp/opencode.log 2>&1 &";
  await execFileAsync(
    spriteCliPath,
    ["exec", "-s", spriteName, "--", "bash", "-l", "-c", startCmd],
    {
      env: { ...process.env, SPRITES_TOKEN: token },
      timeout: 30_000,
    },
  );
}

async function isOpenCodeServeRunning(spriteName: string, token: string): Promise<boolean> {
  const spriteCliPath =
    process.env["SPRITE_CLI_PATH"] || `${process.env["HOME"]}/.local/bin/sprite`;
  try {
    const { stdout } = await execFileAsync(
      spriteCliPath,
      ["exec", "-s", spriteName, "--", "pgrep", "-f", "opencode serve"],
      { env: { ...process.env, SPRITES_TOKEN: token }, timeout: 10_000 },
    );
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

async function killOpenCodeServe(spriteName: string, token: string): Promise<void> {
  const spriteCliPath =
    process.env["SPRITE_CLI_PATH"] || `${process.env["HOME"]}/.local/bin/sprite`;
  try {
    await execFileAsync(
      spriteCliPath,
      ["exec", "-s", spriteName, "--", "pkill", "-f", "opencode serve"],
      { env: { ...process.env, SPRITES_TOKEN: token }, timeout: 10_000 },
    );
  } catch {
    void 0;
  }
}

async function getOpenCodeLogs(spriteName: string, token: string, lines: number): Promise<string> {
  const spriteCliPath =
    process.env["SPRITE_CLI_PATH"] || `${process.env["HOME"]}/.local/bin/sprite`;
  try {
    const { stdout } = await execFileAsync(
      spriteCliPath,
      ["exec", "-s", spriteName, "--", "tail", `-n`, String(lines), "/tmp/opencode.log"],
      { env: { ...process.env, SPRITES_TOKEN: token }, timeout: 10_000 },
    );
    return stdout;
  } catch {
    return "";
  }
}

async function loadSpritesModule(): Promise<SpritesModule> {
  if (!spritesModulePromise) {
    spritesModulePromise = import("@fly/sprites").then((mod) => {
      const spritesClient = isRecord(mod) ? mod["SpritesClient"] : undefined;
      if (typeof spritesClient !== "function") {
        throw new Error("Invalid @fly/sprites module: missing SpritesClient export");
      }
      return { SpritesClient: spritesClient as SpritesClientCtor };
    });
  }
  return await spritesModulePromise;
}

function unwrapSession(value: unknown): unknown {
  if (isRecord(value) && value["session"] !== undefined) {
    return value["session"];
  }
  return value;
}

async function createRemoteSession(sprite: unknown, config: RuntimeCreateConfig): Promise<unknown> {
  const options: UnknownRecord = {
    id: config.sessionId,
    command: config.launchCommand,
    cwd: config.workspacePath,
    env: config.environment,
  };

  const created = await callMethod(sprite, "createSession", options);
  if (created !== undefined) {
    return unwrapSession(created);
  }

  const spawned = await callMethod(sprite, "spawn", options);
  if (spawned !== undefined) {
    return unwrapSession(spawned);
  }

  throw new Error("Sprites API did not expose createSession() or spawn() for this sprite");
}

async function ingestRemoteOutput(state: SessionState): Promise<void> {
  const readOutput = await callMethod(state.session, "readOutput");
  if (readOutput !== undefined) {
    pushOutputLines(state, toText(readOutput));
    return;
  }

  const output = await callMethod(state.session, "output");
  if (output !== undefined) {
    pushOutputLines(state, toText(output));
    return;
  }

  const logs = await callMethod(state.session, "logs");
  if (logs !== undefined) {
    pushOutputLines(state, toText(logs));
  }
}

async function writeRemoteInput(state: SessionState, message: string): Promise<void> {
  const payload = `${message}\n`;

  if (isRecord(state.session) && asFunction(state.session["write"])) {
    await callMethod(state.session, "write", payload);
    return;
  }

  if (isRecord(state.session) && asFunction(state.session["send"])) {
    await callMethod(state.session, "send", payload);
    return;
  }

  if (isRecord(state.session) && isRecord(state.session["stdin"])) {
    const stdinWrite = asFunction((state.session["stdin"] as UnknownRecord)["write"]);
    if (stdinWrite) {
      await stdinWrite.call(state.session["stdin"], payload);
      return;
    }
  }

  throw new Error("Sprites session does not support write/send/stdin.write input methods");
}

async function killRemoteSession(state: SessionState): Promise<void> {
  const killResult = await callMethod(state.session, "kill");
  if (killResult !== undefined) return;

  const terminateResult = await callMethod(state.session, "terminate");
  if (terminateResult !== undefined) return;

  await callMethod(state.session, "close");
}

async function sessionAlive(state: SessionState): Promise<boolean> {
  const isAliveResult = await callMethod(state.session, "isAlive");
  if (typeof isAliveResult === "boolean") {
    return isAliveResult;
  }

  const status = await callMethod(state.session, "status");
  if (typeof status === "string") {
    const normalized = status.toLowerCase();
    return !["exited", "stopped", "dead", "terminated", "completed", "failed"].includes(normalized);
  }

  const exitCode = await callMethod(state.session, "exitCode");
  if (typeof exitCode === "number") {
    return false;
  }
  if (exitCode === null || exitCode === undefined) {
    return true;
  }

  const getSessionResult = await callMethod(state.sprite, "getSession", state.sessionId);
  if (getSessionResult !== undefined) {
    const sessionText = toText(getSessionResult).toLowerCase();
    return !sessionText.includes("exited") && !sessionText.includes("dead");
  }

  const listed = await callMethod(state.sprite, "listSessions");
  if (Array.isArray(listed)) {
    for (const entry of listed) {
      if (!isRecord(entry)) continue;
      if (String(entry["id"] ?? "") !== state.sessionId) continue;
      const entryStatus = String(entry["status"] ?? "").toLowerCase();
      if (!entryStatus) return true;
      return !["exited", "stopped", "dead", "terminated", "completed", "failed"].includes(
        entryStatus,
      );
    }
  }

  return true;
}

export function create(): Runtime {
  const sessions = new Map<string, SessionState>();

  return {
    name: "sprites",

    async create(config: RuntimeCreateConfig): Promise<RuntimeHandle> {
      assertValidSessionId(config.sessionId);

      if (sessions.has(config.sessionId)) {
        throw new Error(`Runtime session '${config.sessionId}' already exists`);
      }

      const token = process.env["SPRITES_TOKEN"]?.trim();
      if (!token) {
        throw new Error("SPRITES_TOKEN is required for sprites runtime");
      }

      const spriteName = `ao-${config.sessionId}`;
      const isOpencode = isOpencodeAgent(config.launchCommand);

      await ensureSpriteExists(spriteName, token);

      const { stdout: repoUrl } = await execFileAsync(
        "git",
        ["-C", config.workspacePath, "remote", "get-url", "origin"],
        { timeout: 10_000 },
      );
      const { stdout: branchName } = await execFileAsync(
        "git",
        ["-C", config.workspacePath, "rev-parse", "--abbrev-ref", "HEAD"],
        { timeout: 10_000 },
      );
      await ensureRepoCloned(spriteName, repoUrl.trim(), branchName.trim(), token);

      let opencodePassword: string | undefined;

      if (isOpencode) {
        await copyOpenCodeConfigsToSprite(spriteName, token);
        await ensureOpenCodeInstalled(spriteName, token);
        opencodePassword = randomUUID().slice(0, 16);
        await startOpenCodeServe(spriteName, token, opencodePassword);
      } else {
        const { SpritesClient } = await loadSpritesModule();
        const client = new SpritesClient(token);
        const sprite = await callMethod(client, "sprite", spriteName);
        if (!sprite) {
          throw new Error(`Sprites client did not return a sprite for '${spriteName}'`);
        }
        await copyOpenCodeConfigs(config.workspacePath);
        const session = await createRemoteSession(sprite, {
          ...config,
          workspacePath: SPRITE_WORKSPACE_PATH,
        });
        const state: SessionState = {
          createdAt: Date.now(),
          spriteName,
          sessionId: config.sessionId,
          sprite,
          session,
          outputLines: [],
        };
        sessions.set(config.sessionId, state);
        return {
          id: config.sessionId,
          runtimeName: "sprites",
          data: { createdAt: state.createdAt, spriteName, sessionId: config.sessionId },
        };
      }

      const state: SessionState = {
        createdAt: Date.now(),
        spriteName,
        sessionId: config.sessionId,
        sprite: null,
        session: null,
        outputLines: [],
        opencodePassword,
        isOpencodeServe: true,
      };

      sessions.set(config.sessionId, state);

      const prompt = extractOpencodePrompt(config.launchCommand);
      if (prompt && opencodePassword) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        const spriteCliPath =
          process.env["SPRITE_CLI_PATH"] || `${process.env["HOME"]}/.local/bin/sprite`;
        const credentials = Buffer.from(`opencode:${opencodePassword}`).toString("base64");
        try {
          const { stdout } = await execFileAsync(
            spriteCliPath,
            [
              "exec",
              "-s",
              spriteName,
              "--",
              "curl",
              "-s",
              "-u",
              "opencode:" + opencodePassword,
              "-X",
              "POST",
              "-H",
              "Content-Type: application/json",
              "-d",
              JSON.stringify({ parts: [{ type: "text", text: prompt }] }),
              `http://127.0.0.1:${SPRITE_HTTP_PORT}/session/${config.sessionId}/message`,
            ],
            { env: { ...process.env, SPRITES_TOKEN: token }, timeout: 60_000 },
          );
          state.outputLines.push(`[INFO] Initial prompt sent: ${stdout.slice(0, 200)}`);
        } catch (err) {
          const errorMessage = err instanceof Error ? err.message : String(err);
          state.outputLines.push(`[WARN] Failed to send initial prompt: ${errorMessage}`);
        }
      }

      return {
        id: config.sessionId,
        runtimeName: "sprites",
        data: {
          createdAt: state.createdAt,
          spriteName,
          sessionId: config.sessionId,
        },
      };
    },

    async destroy(handle: RuntimeHandle): Promise<void> {
      const key = String(handle.data["sessionId"] ?? handle.id);
      const state = sessions.get(key);
      if (!state) {
        return;
      }

      try {
        if (state.isOpencodeServe) {
          await killOpenCodeServe(state.spriteName, process.env["SPRITES_TOKEN"] || "");
        } else {
          await killRemoteSession(state);
        }
      } finally {
        sessions.delete(key);
      }
    },

    async sendMessage(handle: RuntimeHandle, message: string): Promise<void> {
      const key = String(handle.data["sessionId"] ?? handle.id);
      const state = sessions.get(key);
      if (!state) {
        throw new Error(`Runtime session '${key}' not found`);
      }

      if (state.opencodePassword) {
        const spriteCliPath =
          process.env["SPRITE_CLI_PATH"] || `${process.env["HOME"]}/.local/bin/sprite`;
        const token = process.env["SPRITES_TOKEN"] || "";
        await execFileAsync(
          spriteCliPath,
          [
            "exec",
            "-s",
            state.spriteName,
            "--",
            "curl",
            "-s",
            "-u",
            "opencode:" + state.opencodePassword,
            "-X",
            "POST",
            "-H",
            "Content-Type: application/json",
            "-d",
            JSON.stringify({ parts: [{ type: "text", text: message }] }),
            `http://127.0.0.1:${SPRITE_HTTP_PORT}/session/${state.sessionId}/message`,
          ],
          { env: { ...process.env, SPRITES_TOKEN: token }, timeout: 120_000 },
        );
        return;
      }

      await writeRemoteInput(state, message);
    },

    async getOutput(handle: RuntimeHandle, lines = 200): Promise<string> {
      const key = String(handle.data["sessionId"] ?? handle.id);
      const state = sessions.get(key);
      if (!state) {
        return "";
      }

      if (state.isOpencodeServe) {
        const logs = await getOpenCodeLogs(
          state.spriteName,
          process.env["SPRITES_TOKEN"] || "",
          lines,
        );
        state.outputLines.push(...logs.split("\n").filter(Boolean));
      } else {
        await ingestRemoteOutput(state);
      }
      const safeLines = Number.isFinite(lines) ? Math.max(1, Math.floor(lines)) : 200;
      return state.outputLines.slice(-safeLines).join("\n");
    },

    async isAlive(handle: RuntimeHandle): Promise<boolean> {
      const key = String(handle.data["sessionId"] ?? handle.id);
      const state = sessions.get(key);
      const token = process.env["SPRITES_TOKEN"] || "";
      const spriteName = String(handle.data["spriteName"] || "");

      if (spriteName && spriteName.startsWith("ao-")) {
        return await isOpenCodeServeRunning(spriteName, token);
      }

      if (!state) {
        return false;
      }
      if (state.isOpencodeServe) {
        return await isOpenCodeServeRunning(state.spriteName, token);
      }
      return await sessionAlive(state);
    },

    async getAttachInfo(handle: RuntimeHandle): Promise<AttachInfo> {
      const spriteName = String(handle.data["spriteName"] ?? `ao-${handle.id}`);
      const state = sessions.get(String(handle.data["sessionId"] ?? handle.id));

      if (state?.opencodePassword) {
        const spriteUrl = getSpriteUrl(spriteName);
        return {
          type: "sprites",
          target: spriteName,
          command: `opencode attach ${spriteUrl}`,
        };
      }

      return {
        type: "sprites",
        target: spriteName,
        command: `sprite console -s ${spriteName}`,
      };
    },
  };
}

export default { manifest, create } satisfies PluginModule<Runtime>;
