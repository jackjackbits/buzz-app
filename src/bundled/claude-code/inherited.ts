// The MCP servers in Claude Code's own user config, which the owner can turn
// on for an agent: every launch is strict, and is given the definitions of
// those turned on. Claude keeps user-scope servers in
// `~/.claude.json`, local-scope ones under that file's `projects[<folder>]`,
// and a project's in its `.mcp.json`.
import type { McpInherited } from "../../features/agents/mcp-servers";

type ReadFile = (
  path: string,
  options?: Readonly<{ cwd?: string }>,
) => Promise<Uint8Array>;

/** A config file, parsed: undefined when it isn't there, `null` when it
 * can't be read or parsed, which is not the same as an empty config. */
async function json(
  readFile: ReadFile,
  path: string,
  cwd?: string,
): Promise<unknown> {
  let bytes: Uint8Array;
  try {
    bytes = await readFile(path, cwd ? { cwd } : undefined);
  } catch (error) {
    // The host's one way of saying the file isn't there.
    return String(error).includes("No such file") ? undefined : null;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) ?? {};
  } catch {
    return null;
  }
}

/** The `mcpServers` table in a parsed config; empty when absent. */
function table(config: unknown): Readonly<Record<string, unknown>> {
  const servers = (config as { mcpServers?: unknown } | undefined)?.mcpServers;
  return servers && typeof servers === "object"
    ? (servers as Record<string, unknown>)
    : {};
}

const sorted = (value: unknown) =>
  value && typeof value === "object" ? Object.keys(value).sort() : [];

/** What Claude Code starts a server with, without the values of its
 * variables or headers. */
function definition(server: unknown) {
  const s = (server ?? {}) as Record<string, unknown>;
  return [
    s.type ?? null,
    s.command ?? null,
    s.args ?? null,
    s.url ?? null,
    s.disabled ?? null,
    sorted(s.env),
    sorted(s.headers),
  ];
}

/** One read of `~/.claude.json`, which every folder's snapshot can share. */
export const claudeUserConfig = (readFile: ReadFile) =>
  json(readFile, "~/.claude.json");

export type ClaudeSnapshot = Readonly<{
  servers: readonly McpInherited[];
  /** Each server's definition as its config has it, secrets included, by
   * name: for a launch's `--mcp-config`, never a print. */
  definitions: Readonly<Record<string, unknown>>;
  /** The definitions of the servers `on` names, without secrets; undefined
   * when a file couldn't be parsed. */
  print: (on: readonly string[]) => string | undefined;
}>;

/** Where Claude Code reads managed servers, by OS, as its docs give them. */
const MANAGED = [
  "/Library/Application Support/ClaudeCode/managed-mcp.json",
  "/etc/claude-code/managed-mcp.json",
  "C:\\Program Files\\ClaudeCode\\managed-mcp.json",
];

/** The managed config: the first of `MANAGED` this OS has. Another OS's
 * path can't be read here, so a file that can't be read counts as absent. */
async function claudeManaged(readFile: ReadFile): Promise<unknown> {
  for (const path of MANAGED) {
    const config = await json(readFile, path);
    if (config) return config;
  }
  return undefined;
}

const PLUGIN_ROOT = `$${"{CLAUDE_PLUGIN_ROOT}"}`;

/** `value` with every `${CLAUDE_PLUGIN_ROOT}` in its strings made `root`,
 * as Claude Code expands a plugin's definitions. */
function rooted(value: unknown, root: string): unknown {
  if (typeof value === "string") return value.replaceAll(PLUGIN_ROOT, root);
  if (Array.isArray(value)) return value.map((v) => rooted(v, root));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, rooted(v, root)]),
    );
  return value;
}

/** The MCP servers of the Claude Code plugins enabled for `folder`, named as
 * Claude names them, `plugin:<plugin>:<server>`. Claude keeps these in files
 * it doesn't document, so any that can't be read or parsed gives none. */
async function claudePlugins(
  readFile: ReadFile,
  cwd?: string,
  folder?: string,
): Promise<Record<string, unknown>> {
  const settings = await Promise.all([
    json(readFile, "~/.claude/settings.json"),
    ...(cwd
      ? [
          json(readFile, ".claude/settings.json", cwd),
          json(readFile, ".claude/settings.local.json", cwd),
        ]
      : []),
  ]);
  const installed = await json(
    readFile,
    "~/.claude/plugins/installed_plugins.json",
  );
  if (!installed || settings.includes(null)) return {};
  const enabled: Record<string, unknown> = Object.assign(
    {},
    ...settings.map(
      (s) => (s as { enabledPlugins?: object } | undefined)?.enabledPlugins,
    ),
  );
  const plugins = (installed as { plugins?: unknown }).plugins;
  if (!plugins || typeof plugins !== "object") return {};
  const servers: Record<string, unknown> = {};
  for (const [id, installs] of Object.entries(plugins)) {
    if (enabled[id] !== true || !Array.isArray(installs)) continue;
    // The user's install, or one for this project.
    const install = installs.find(
      (i) => i?.scope === "user" || (folder && i?.projectPath === folder),
    ) as { installPath?: unknown } | undefined;
    const root = install?.installPath;
    if (typeof root !== "string") return {};
    const [file, manifest] = await Promise.all([
      json(readFile, `${root}/.mcp.json`),
      json(readFile, `${root}/.claude-plugin/plugin.json`),
    ]);
    if (file === null || manifest === null) return {};
    const inline = (manifest as { mcpServers?: unknown } | undefined)
      ?.mcpServers;
    const name = id.split("@")[0];
    for (const [server, definition] of Object.entries({
      ...table(file),
      ...(inline && typeof inline === "object" ? inline : {}),
    }))
      servers[`plugin:${name}:${server}`] = rooted(definition, root);
  }
  return servers;
}

/** The servers in managed `managed-mcp.json`, in `~/.claude.json` and, for a session in `cwd`, its local
 * scope there (keyed by the folder's absolute path, which `resolve` gives)
 * and that project's `.mcp.json`. A name in more than one is listed once,
 * from the first: managed, then as Claude Code ranks the rest, local, then
 * project, then user.
 * `user` is a shared read of `~/.claude.json`. */
export async function claudeSnapshot(
  readFile: ReadFile | undefined,
  cwd?: string,
  resolve?: (path: string) => Promise<string>,
  user?: Promise<unknown>,
): Promise<ClaudeSnapshot> {
  if (!readFile) return { servers: [], definitions: {}, print: () => "[]" };
  const [managed, mine, project, folder] = await Promise.all([
    claudeManaged(readFile),
    user ?? claudeUserConfig(readFile),
    cwd ? json(readFile, ".mcp.json", cwd) : undefined,
    cwd && resolve ? resolve(cwd).catch(() => undefined) : undefined,
  ]);
  const projects = (mine as { projects?: Record<string, unknown> } | undefined)
    ?.projects;
  const local =
    folder && projects && Object.hasOwn(projects, folder)
      ? projects[folder]
      : undefined;
  const plugins = await claudePlugins(readFile, cwd, folder);
  const tables = [
    [managed, "From your organization's managed Claude Code config"],
    [local, "From your Claude Code config for this folder"],
    [project, "From this project's .mcp.json"],
    [mine, "From your Claude Code config"],
    [{ mcpServers: plugins }, "From a Claude Code plugin"],
  ] as const;
  const PROJECT = 2;
  // The names the folder's local scope turned off, as Claude's own toggle
  // does, with its list for `.mcp.json` servers; one marked `disabled` is off
  // too. Each is left out, and hides any server of its name ranked below.
  const names = (v: unknown) => (Array.isArray(v) ? v : []);
  const l = (local ?? {}) as {
    disabledMcpServers?: unknown;
    disabledMcpjsonServers?: unknown;
  };
  const off = names(l.disabledMcpServers);
  const offProject = names(l.disabledMcpjsonServers);
  const seen = new Set<string>();
  const definitions: Record<string, unknown> = {};
  const servers = tables.flatMap(([config, source], at) =>
    Object.entries(table(config)).flatMap(([name, server]) => {
      if (seen.has(name)) return [];
      seen.add(name);
      if (
        (server as { disabled?: unknown } | null)?.disabled === true ||
        off.includes(name) ||
        (at === PROJECT && offProject.includes(name))
      )
        return [];
      definitions[name] = server;
      return [{ name, source }];
    }),
  );
  // Only the servers turned on start, so only theirs can need a restart.
  const print = (on: readonly string[]) =>
    mine === null || project === null
      ? undefined
      : JSON.stringify(
          Object.keys(definitions)
            .filter((name) => on.includes(name))
            .sort()
            .map((name) => [name, definition(definitions[name])]),
        );
  return { servers, definitions, print };
}

/** The inherited servers alone. */
export const claudeInherited = async (
  ...args: Parameters<typeof claudeSnapshot>
): Promise<readonly McpInherited[]> => (await claudeSnapshot(...args)).servers;

/** Reads a settings request already made, for `claudeChanged` to share:
 * its read of `~/.claude.json` and the prints of the folders it read. */
export type ClaudeReads = Readonly<{
  user: Promise<unknown>;
  folders: ReadonlyMap<string, Promise<ClaudeSnapshot>>;
}>;

/** Whether any process `started` with other servers than its folder has
 * now. Each folder is read once, sharing one read of `~/.claude.json` and
 * any of `reads`; a print that can't be read, then or now, counts as
 * unchanged. */
export async function claudeChanged(
  readFile: ReadFile | undefined,
  started: readonly Readonly<{
    folder: string;
    on: readonly string[];
    print: Promise<string | undefined>;
  }>[],
  resolve?: (path: string) => Promise<string>,
  reads?: ClaudeReads,
): Promise<boolean> {
  if (!readFile || !started.length) return false;
  const user = reads?.user ?? claudeUserConfig(readFile);
  const now = new Map(reads?.folders);
  const fresh = (folder: string) => {
    let snapshot = now.get(folder);
    if (!snapshot) {
      snapshot = claudeSnapshot(readFile, folder, resolve, user);
      now.set(folder, snapshot);
    }
    return snapshot;
  };
  const changed = await Promise.all(
    started.map(async ({ folder, on, print }) => {
      const [then, snapshot] = await Promise.all([print, fresh(folder)]);
      const current = snapshot.print(on);
      return then !== undefined && current !== undefined && then !== current;
    }),
  );
  return changed.some(Boolean);
}
