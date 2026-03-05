import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@fly/sprites", () => {
  class MockSession {
    private alive = true;
    private readonly chunks: string[] = [];

    async write(input: string): Promise<void> {
      this.chunks.push(`echo:${input.trimEnd()}`);
    }

    async readOutput(): Promise<string> {
      const output = this.chunks.join("\n");
      this.chunks.length = 0;
      return output;
    }

    async kill(): Promise<void> {
      this.alive = false;
    }

    async isAlive(): Promise<boolean> {
      return this.alive;
    }
  }

  class MockSprite {
    private readonly sessions = new Map<string, MockSession>();

    async createSession(options: { id: string }): Promise<{ session: MockSession }> {
      const session = new MockSession();
      this.sessions.set(options.id, session);
      return { session };
    }
  }

  class MockSpritesClient {
    static sprites = new Map<string, MockSprite>();

    constructor(_token: string) {}

    sprite(name: string): MockSprite {
      const existing = MockSpritesClient.sprites.get(name);
      if (existing) {
        return existing;
      }
      const sprite = new MockSprite();
      MockSpritesClient.sprites.set(name, sprite);
      return sprite;
    }

    static reset(): void {
      MockSpritesClient.sprites.clear();
    }
  }

  return {
    SpritesClient: MockSpritesClient,
    __mock: {
      reset: () => MockSpritesClient.reset(),
    },
  };
});

import { create, manifest, default as defaultExport } from "../index.js";

async function resetSpritesMock(): Promise<void> {
  const moduleValue = (await import("@fly/sprites")) as unknown;
  if (!moduleValue || typeof moduleValue !== "object") {
    return;
  }

  const moduleRecord = moduleValue as Record<string, unknown>;
  const mockValue = moduleRecord["__mock"];
  if (!mockValue || typeof mockValue !== "object") {
    return;
  }

  const reset = (mockValue as Record<string, unknown>)["reset"];
  if (typeof reset === "function") {
    await Promise.resolve(reset());
  }
}

describe("runtime-sprites plugin", () => {
  beforeEach(async () => {
    await resetSpritesMock();
    vi.restoreAllMocks();
    process.env["SPRITES_TOKEN"] = "test-token";
  });

  it("exports manifest and plugin module", () => {
    expect(manifest).toEqual({
      name: "sprites",
      slot: "runtime",
      description: "Runtime plugin: sprites.dev sessions",
      version: "0.1.0",
    });
    expect(defaultExport.manifest).toEqual(manifest);
    expect(typeof defaultExport.create).toBe("function");
  });

  it("creates, sends input, reads output, and destroys session", async () => {
    const runtime = create();
    const handle = await runtime.create({
      sessionId: "session_1",
      workspacePath: "/workspace",
      launchCommand: "opencode",
      environment: { AO_SESSION_ID: "session_1" },
    });

    expect(handle.runtimeName).toBe("sprites");
    expect(await runtime.isAlive(handle)).toBe(true);

    await runtime.sendMessage(handle, "hello sprites");
    const output = await runtime.getOutput(handle, 20);
    expect(output).toContain("echo:hello sprites");

    await runtime.destroy(handle);
    expect(await runtime.isAlive(handle)).toBe(false);
  });

  it("returns empty output for unknown session", async () => {
    const runtime = create();
    const output = await runtime.getOutput({ id: "missing", runtimeName: "sprites", data: {} }, 10);
    expect(output).toBe("");
  });

  it("throws for invalid session id", async () => {
    const runtime = create();
    await expect(
      runtime.create({
        sessionId: "bad/session",
        workspacePath: "/workspace",
        launchCommand: "opencode",
        environment: {},
      }),
    ).rejects.toThrow("Invalid session ID");
  });

  it("throws when SPRITES_TOKEN is missing", async () => {
    const runtime = create();
    delete process.env["SPRITES_TOKEN"];

    await expect(
      runtime.create({
        sessionId: "session_2",
        workspacePath: "/workspace",
        launchCommand: "opencode",
        environment: {},
      }),
    ).rejects.toThrow("SPRITES_TOKEN is required");
  });
});
