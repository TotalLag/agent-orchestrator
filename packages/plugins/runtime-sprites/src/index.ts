import type {
  AttachInfo,
  PluginModule,
  Runtime,
  RuntimeCreateConfig,
  RuntimeHandle,
} from "@composio/ao-core";
import { execFile } from "node:child_process";
import { access, cp, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SAFE_SESSION_ID = /^[a-zA-Z0-9_-]+$/;
const MAX_OUTPUT_LINES = 1000;
const SPRITE_EXISTS_CACHE = new Map<string, boolean>();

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

      const { SpritesClient } = await loadSpritesModule();
      const client = new SpritesClient(token);
      const spriteName = `ao-${config.sessionId}`;

      await ensureSpriteExists(spriteName, token);
      await copyOpenCodeConfigs(config.workspacePath);

      const sprite = await callMethod(client, "sprite", spriteName);
      if (!sprite) {
        throw new Error(`Sprites client did not return a sprite for '${spriteName}'`);
      }

      const session = await createRemoteSession(sprite, config);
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
        await killRemoteSession(state);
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

      await writeRemoteInput(state, message);
    },

    async getOutput(handle: RuntimeHandle, lines = 200): Promise<string> {
      const key = String(handle.data["sessionId"] ?? handle.id);
      const state = sessions.get(key);
      if (!state) {
        return "";
      }

      await ingestRemoteOutput(state);
      const safeLines = Number.isFinite(lines) ? Math.max(1, Math.floor(lines)) : 200;
      return state.outputLines.slice(-safeLines).join("\n");
    },

    async isAlive(handle: RuntimeHandle): Promise<boolean> {
      const key = String(handle.data["sessionId"] ?? handle.id);
      const state = sessions.get(key);
      if (!state) {
        return false;
      }
      return await sessionAlive(state);
    },

    async getAttachInfo(handle: RuntimeHandle): Promise<AttachInfo> {
      const spriteName = String(handle.data["spriteName"] ?? `ao-${handle.id}`);
      return {
        type: "sprites",
        target: spriteName,
        command: `sprite console -s ${spriteName}`,
      };
    },
  };
}

export default { manifest, create } satisfies PluginModule<Runtime>;
