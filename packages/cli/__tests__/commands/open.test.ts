import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

type TestSession = {
  id: string;
  projectId: string;
  runtimeHandle: { id: string } | null;
};

const { mockExec, mockConfigRef, mockSessionsRef, mockGetAttachCommand } = vi.hoisted(() => ({
  mockExec: vi.fn(),
  mockConfigRef: { current: null as Record<string, unknown> | null },
  mockSessionsRef: { current: [] as TestSession[] },
  mockGetAttachCommand: vi.fn(),
}));

vi.mock("../../src/lib/shell.js", () => ({
  exec: mockExec,
  execSilent: vi.fn(),
  tmux: vi.fn(),
  git: vi.fn(),
  gh: vi.fn(),
  getTmuxSessions: vi.fn(),
  getTmuxActivity: vi.fn().mockResolvedValue(null),
}));

vi.mock("@composio/ao-core", () => ({
  loadConfig: () => mockConfigRef.current,
}));

vi.mock("../../src/lib/create-session-manager.js", () => ({
  getSessionManager: vi.fn(async () => ({
    list: vi.fn(async () => mockSessionsRef.current),
  })),
}));

vi.mock("../../src/lib/plugins.js", () => ({
  getRuntime: vi.fn(() => undefined),
}));

vi.mock("../../src/lib/session-utils.js", () => ({
  getAttachCommand: mockGetAttachCommand,
}));

import { Command } from "commander";
import { registerOpen } from "../../src/commands/open.js";

let program: Command;
let consoleSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  mockConfigRef.current = {
    dataDir: "/tmp/ao",
    worktreeDir: "/tmp/wt",
    port: 3000,
    defaults: {
      runtime: "tmux",
      agent: "claude-code",
      workspace: "worktree",
      notifiers: ["desktop"],
    },
    projects: {
      "my-app": {
        name: "My App",
        repo: "org/my-app",
        path: "/home/user/my-app",
        defaultBranch: "main",
        sessionPrefix: "app",
      },
      backend: {
        name: "Backend",
        repo: "org/backend",
        path: "/home/user/backend",
        defaultBranch: "main",
      },
    },
    notifiers: {},
    notificationRouting: {},
    reactions: {},
  } as Record<string, unknown>;

  program = new Command();
  program.exitOverride();
  registerOpen(program);
  consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw new Error(`process.exit(${code})`);
  });

  mockExec.mockReset();
  mockSessionsRef.current = [];
  mockGetAttachCommand.mockReset();
  mockExec.mockResolvedValue({ stdout: "", stderr: "" });
  mockGetAttachCommand.mockResolvedValue("tmux attach -t fallback");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("open command", () => {
  it("opens all sessions when target is 'all'", async () => {
    mockSessionsRef.current = [
      { id: "app-1", projectId: "my-app", runtimeHandle: { id: "app-1" } },
      { id: "app-2", projectId: "my-app", runtimeHandle: { id: "app-2" } },
      { id: "backend-1", projectId: "backend", runtimeHandle: { id: "backend-1" } },
    ];

    await program.parseAsync(["node", "test", "open", "all"]);

    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).toContain("Opening 3 sessions");
    expect(output).toContain("app-1");
    expect(output).toContain("app-2");
    expect(output).toContain("backend-1");
  });

  it("opens all sessions when no target given", async () => {
    mockSessionsRef.current = [
      { id: "app-1", projectId: "my-app", runtimeHandle: { id: "app-1" } },
    ];

    await program.parseAsync(["node", "test", "open"]);

    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).toContain("Opening 1 session");
  });

  it("opens sessions for a specific project", async () => {
    mockSessionsRef.current = [
      { id: "app-1", projectId: "my-app", runtimeHandle: { id: "app-1" } },
      { id: "app-2", projectId: "my-app", runtimeHandle: { id: "app-2" } },
      { id: "backend-1", projectId: "backend", runtimeHandle: { id: "backend-1" } },
    ];

    await program.parseAsync(["node", "test", "open", "my-app"]);

    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).toContain("Opening 2 sessions");
    expect(output).toContain("app-1");
    expect(output).toContain("app-2");
    expect(output).not.toContain("backend-1");
  });

  it("opens a single session by name", async () => {
    mockSessionsRef.current = [
      { id: "app-1", projectId: "my-app", runtimeHandle: { id: "app-1" } },
      { id: "app-2", projectId: "my-app", runtimeHandle: { id: "app-2" } },
    ];

    await program.parseAsync(["node", "test", "open", "app-1"]);

    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).toContain("Opening 1 session");
    expect(output).toContain("app-1");
  });

  it("rejects unknown target", async () => {
    mockSessionsRef.current = [
      { id: "app-1", projectId: "my-app", runtimeHandle: { id: "app-1" } },
    ];

    await expect(program.parseAsync(["node", "test", "open", "nonexistent"])).rejects.toThrow(
      "process.exit(1)",
    );
  });

  it("passes --new-window flag to open-iterm-tab", async () => {
    mockSessionsRef.current = [
      { id: "app-1", projectId: "my-app", runtimeHandle: { id: "app-1" } },
    ];

    await program.parseAsync(["node", "test", "open", "-w", "app-1"]);

    expect(mockExec).toHaveBeenCalledWith("open-iterm-tab", ["--new-window", "app-1"]);
  });

  it("falls back gracefully when open-iterm-tab fails", async () => {
    mockSessionsRef.current = [
      { id: "app-1", projectId: "my-app", runtimeHandle: { id: "app-1" } },
    ];
    mockGetAttachCommand.mockResolvedValue("sprite console -s ao-app-1");
    mockExec.mockRejectedValue(new Error("command not found"));

    await program.parseAsync(["node", "test", "open", "app-1"]);

    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).toContain("sprite console -s ao-app-1");
  });

  it("shows 'No sessions to open' when none exist", async () => {
    mockSessionsRef.current = [];

    await program.parseAsync(["node", "test", "open", "my-app"]);

    const output = consoleSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).toContain("No sessions to open");
  });
});
