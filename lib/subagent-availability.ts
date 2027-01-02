import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { parseFrontmatter } from "./frontmatter";
import { getProjectTrustStatus } from "./project-trust";
import type { SubagentProfile } from "./subagents";

/**
 * Whether a profile can use everything it names on this computer. A shared
 * profile still arrives when another computer has a model, tool, MCP server or
 * skill this one lacks; the Agents list marks it as not fully usable there, and
 * running it keeps the existing fallback behaviour (docs/agents/subagents.md):
 * a missing model refuses the run with "Subagent model not found"; unknown
 * tools are dropped and missing extension/MCP tools simply stay out; a missing
 * skill becomes a line in the child's prompt; a missing MCP server is not
 * connected.
 */
export interface SubagentMissingResources {
  model?: string;
  tools: string[];
  mcpServers: string[];
  skills: string[];
}

export interface SubagentAvailability {
  usable: boolean;
  missing: SubagentMissingResources;
}

export interface SubagentEnvironment {
  hasModel?: (reference: string) => boolean;
  tools?: ReadonlySet<string>;
  mcpServers?: ReadonlySet<string>;
  skills?: ReadonlySet<string>;
  extensions?: ReadonlySet<string>;
}

const ALL_BUILTIN_TOOLS = new Set(["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"]);
const MCP_RESOURCE_TOOLS = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === "string").map((entry) => entry.trim()).filter(Boolean);
  if (typeof value === "string") return value.split(",").map((entry) => entry.trim()).filter(Boolean);
  return [];
}

function rawFrontmatter(profile: SubagentProfile): Record<string, unknown> {
  if (!profile.filePath) return {};
  try {
    if (statSync(profile.filePath).size > 512 * 1024) return {};
    const { data } = parseFrontmatter(readFileSync(profile.filePath, "utf8"));
    return data ?? {};
  } catch {
    return {};
  }
}

function mcpServerOfTool(name: string): string | null {
  if (!name.startsWith("mcp__")) return null;
  const rest = name.slice("mcp__".length);
  const sep = rest.indexOf("__");
  const server = sep > 0 ? rest.slice(0, sep) : rest;
  return server || null;
}

/** The profile's missing resources against the given environment. */
export function subagentProfileAvailability(profile: SubagentProfile, env: SubagentEnvironment): SubagentAvailability {
  const missing: SubagentMissingResources = { tools: [], mcpServers: [], skills: [] };
  if (profile.model && env.hasModel && !env.hasModel(profile.model)) missing.model = profile.model;

  const raw = rawFrontmatter(profile);
  const toolTokens = raw.tools !== undefined
    ? stringList(raw.tools)
    : [...profile.tools, ...(profile.extensionTools ?? [])];
  const tools = env.tools ?? ALL_BUILTIN_TOOLS;
  const addMissing = (list: string[], value: string) => {
    if (!list.includes(value)) list.push(value);
  };
  for (const token of toolTokens) {
    const lower = token.toLowerCase();
    if (lower === "none" || lower === "all" || lower === "*") continue;
    if (lower.startsWith("ext:")) {
      const selector = token.slice(4).trim();
      if (!selector || selector === "*") continue;
      if (env.extensions) {
        const normalized = selector.toLowerCase();
        const found = [...env.extensions].some((name) => {
          const candidate = name.toLowerCase();
          return candidate === normalized || candidate.endsWith(`/${normalized}`) || candidate.endsWith(`@${normalized}`);
        });
        if (!found) addMissing(missing.tools, token);
      }
      continue;
    }
    if (lower.startsWith("mcp__")) {
      const server = mcpServerOfTool(token);
      if (server && env.mcpServers && !env.mcpServers.has(server)) addMissing(missing.mcpServers, server);
      continue;
    }
    if (lower.startsWith("+") || lower.startsWith("-")) continue;
    if (MCP_RESOURCE_TOOLS.has(lower)) {
      if (env.mcpServers && env.mcpServers.size === 0) addMissing(missing.mcpServers, lower);
      continue;
    }
    if (!tools.has(lower)) addMissing(missing.tools, token);
  }
  for (const key of ["mcp_servers", "mcpServers"]) {
    for (const server of stringList(raw[key])) {
      if (env.mcpServers && !env.mcpServers.has(server)) addMissing(missing.mcpServers, server);
    }
  }
  if (profile.mcp === "on" && env.mcpServers && env.mcpServers.size === 0) {
    addMissing(missing.mcpServers, "mcp");
  }
  if (profile.loadSkills && profile.skills !== undefined && env.skills) {
    for (const skill of profile.skills) if (!env.skills.has(skill)) addMissing(missing.skills, skill);
  }
  const usable = !missing.model && missing.tools.length === 0 && missing.mcpServers.length === 0 && missing.skills.length === 0;
  return { usable, missing };
}

function configuredMcpServerNames(agentDir: string, cwd: string): Set<string> {
  const names = new Set<string>();
  const read = (path: string) => {
    try {
      if (statSync(path).size > 1024 * 1024) return;
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
      const servers = (parsed as { mcpServers?: unknown }).mcpServers;
      if (typeof servers !== "object" || servers === null || Array.isArray(servers)) return;
      for (const name of Object.keys(servers)) if (name) names.add(name);
    } catch { /* unreadable or absent: no servers from this file */ }
  };
  read(join(agentDir, "mcp.json"));
  try {
    if (getProjectTrustStatus(cwd, agentDir).trusted) read(join(cwd, ".pi", "mcp.json"));
  } catch { /* trust unreadable: project servers do not apply */ }
  return names;
}

/** Add `availability` to profiles for the Agents settings list. */
export async function withSubagentAvailability(
  profiles: SubagentProfile[],
  cwd: string,
  agentDir = getAgentDir(),
): Promise<SubagentProfile[]> {
  const needsModels = profiles.some((profile) => profile.model);
  const needsSkills = profiles.some((profile) => profile.loadSkills && profile.skills !== undefined && profile.skills.length > 0);
  let hasModel: SubagentEnvironment["hasModel"];
  if (needsModels) {
    try {
      const { getModelRuntimeWithExtensions } = await import("./model-runtime");
      const { parseSubagentModel } = await import("./subagent-runtime");
      const runtime = await getModelRuntimeWithExtensions();
      hasModel = (reference) => {
        try {
          parseSubagentModel(runtime, reference);
          return true;
        } catch {
          return false;
        }
      };
    } catch {
      hasModel = () => false;
    }
  }
  let skills: Set<string> | undefined;
  if (needsSkills) {
    try {
      const { loadSkillsWithInstallInfo } = await import("./skills-service");
      const listed = await loadSkillsWithInstallInfo(cwd);
      skills = new Set(listed.skills.map((skill) => skill.name));
    } catch {
      skills = new Set();
    }
  }
  const env: SubagentEnvironment = {
    ...(hasModel ? { hasModel } : {}),
    tools: ALL_BUILTIN_TOOLS,
    mcpServers: configuredMcpServerNames(agentDir, cwd),
    ...(skills ? { skills } : {}),
  };
  return profiles.map((profile) => ({ ...profile, availability: subagentProfileAvailability(profile, env) }));
}
