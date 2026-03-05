import type { Agent, OrchestratorConfig, Runtime, SCM } from "@composio/ao-core";
import claudeCodePlugin from "@composio/ao-plugin-agent-claude-code";
import codexPlugin from "@composio/ao-plugin-agent-codex";
import aiderPlugin from "@composio/ao-plugin-agent-aider";
import opencodePlugin from "@composio/ao-plugin-agent-opencode";
import processRuntimePlugin from "@composio/ao-plugin-runtime-process";
import spritesRuntimePlugin from "@composio/ao-plugin-runtime-sprites";
import tmuxRuntimePlugin from "@composio/ao-plugin-runtime-tmux";
import githubSCMPlugin from "@composio/ao-plugin-scm-github";

const agentPlugins: Record<string, { create(): Agent }> = {
  "claude-code": claudeCodePlugin,
  codex: codexPlugin,
  aider: aiderPlugin,
  opencode: opencodePlugin,
};

const scmPlugins: Record<string, { create(): SCM }> = {
  github: githubSCMPlugin,
};

const runtimePlugins: Record<string, { create(): Runtime }> = {
  tmux: tmuxRuntimePlugin,
  process: processRuntimePlugin,
  sprites: spritesRuntimePlugin,
};

/**
 * Resolve the Agent plugin for a project (or fall back to the config default).
 * Direct import — no dynamic loading needed since the CLI depends on all agent plugins.
 */
export function getAgent(config: OrchestratorConfig, projectId?: string): Agent {
  const agentName =
    (projectId ? config.projects[projectId]?.agent : undefined) || config.defaults.agent;
  const plugin = agentPlugins[agentName];
  if (!plugin) {
    throw new Error(`Unknown agent plugin: ${agentName}`);
  }
  return plugin.create();
}

/** Get an agent by name directly (for fallback/no-config scenarios). */
export function getAgentByName(name: string): Agent {
  const plugin = agentPlugins[name];
  if (!plugin) {
    throw new Error(`Unknown agent plugin: ${name}`);
  }
  return plugin.create();
}

/**
 * Resolve the SCM plugin for a project (or fall back to "github").
 */
export function getSCM(config: OrchestratorConfig, projectId: string): SCM {
  const scmName = config.projects[projectId]?.scm?.plugin || "github";
  const plugin = scmPlugins[scmName];
  if (!plugin) {
    throw new Error(`Unknown SCM plugin: ${scmName}`);
  }
  return plugin.create();
}

export function getRuntime(config: OrchestratorConfig, projectId?: string): Runtime {
  const runtimeName =
    (projectId ? config.projects[projectId]?.runtime : undefined) || config.defaults.runtime;
  const plugin = runtimePlugins[runtimeName];
  if (!plugin) {
    throw new Error(`Unknown runtime plugin: ${runtimeName}`);
  }
  return plugin.create();
}
