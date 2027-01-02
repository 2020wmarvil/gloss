import { dirname, join } from 'node:path'
/** Earlier names of the new-plugin skill's folders, removed where Gloss wrote them. */
export const LEGACY_BUILTIN_SKILLS = ['plugins', 'gloss-plugins']

type Context = {
  /** The plugin library folder. */
  library: string
  /** Gloss's settings.json. */
  settings: string
  /** What Gloss generates for agents, with `delivery.json`; `state.json` is beside it. */
  runtime: string
  agents: { id: string; name: string }[]
  /** The agents a new plugin is on for. */
  defaultAgents: string[]
}

/**
 * Gloss's built-in skills (SPEC → Plugins → Import, Doctor): `claude` is the name in Claude, inside
 * the plugin `gloss` (`gloss:new-plugin`), like a library plugin's skills; `flat` the name elsewhere.
 */
export type BuiltinSkill = { claude: string; flat: string; render(context: Context, name: string): string }
export const BUILTIN_SKILLS: BuiltinSkill[] = [
  { claude: 'new-plugin', flat: 'gloss-new-plugin', render: (context, name) => newPluginSkill(context, name) },
  { claude: 'doctor', flat: 'gloss-doctor', render: (context, name) => doctorSkill(context, name) },
  { claude: 'settings', flat: 'gloss-settings', render: (context, name) => settingsSkill(context, name) }
]

/**
 * SKILL.md for the settings skill (SPEC → Profiles → Agent setup): how to read and change all of
 * settings.json, with profiles and accounts as its largest part. Plugins stay with new-plugin.
 */
function settingsSkill({ settings, runtime, agents }: Context, name: string): string {
  const dataDir = dirname(settings)
  const sep = settings.includes('\\') ? '\\' : '/'
  const ids = agents.map(a => `\`${a.id}\` (${a.name})`).join(', ')
  return `---
name: ${name}
description: "Read or change the user's Gloss settings: profiles, agents and their accounts (subscriptions, API keys, Bedrock, Vertex, Foundry, Azure OpenAI, model gateways, proxies), MCP servers, the Chats vault, permissions, editor, theme and the rest of settings.json. Use when the user asks to set up or change anything in Gloss's settings, a profile, or an account."
---

# Gloss settings

Everything Gloss's settings screens change is in files you can edit. Gloss watches them: a change shows up at once, and a change it rejects leaves the last good settings in use and shows the problem on the Settings screen.

- Settings: \`${settings}\` (its JSON Schema, \`settings.schema.json\`, is next to it; read it for every field and its allowed values)
- Secrets: \`${dataDir}${sep}credentials.json\`
- Account status (written by Gloss, read only): \`${runtime}${sep}profiles.json\`
- Agents: ${ids}

## Rules

1. **Read before you write.** Load settings.json, change only what the user asked for, and keep everything else (including \`$schema\`) as it is. Write valid JSON with two-space indentation.
2. **settings.json may be pushed to git.** The user may keep it in a git repository. Never put a key, token or password in it. Secrets go in credentials.json (below). If you find one in settings.json, Gloss moves it out on load; still tell the user it was there.
3. **Ask before writing a secret.** Prefer references: an account can read its key from an environment variable (\`keyEnv\`), an AWS profile (\`awsProfile\`) or the gcloud login, so nothing secret is copied. If the user wants a value stored, ask first, and say it is kept in plain text in credentials.json, readable by programs running as them.
4. **Plugins are not here.** Use the \`gloss:new-plugin\` skill (\`gloss-new-plugin\` outside Claude Code) for plugins. A profile only lists which plugins are on in it (\`plugins\`).
5. **Check your work.** After a change, read settings.json back. For accounts, read the status file: it says whether each account is signed in or has its key, and where its folder is.

## Profiles

A profile is a data boundary: its own agents with their accounts, its own projects, plugins, MCP servers and Chats. Nothing crosses between profiles. \`profiles\` in settings.json is a list; there is always at least one. Each profile:

\`\`\`json
{
  "id": "work",
  "name": "Work",
  "color": "#4f8ef7",
  "agents": {
    "claude": {
      "active": "work-max",
      "accounts": [
        { "id": "work-max", "name": "Work Max", "kind": "subscription" },
        { "id": "console", "name": "Console", "kind": "apiKey" }
      ]
    }
  },
  "mcpServers": [],
  "plugins": [],
  "secondBrain": ""
}
\`\`\`

- \`id\`: lowercase letters, digits and hyphens, unique. Never change an existing profile's or account's id: sessions, folders and secrets are keyed by it.
- \`color\`: \`#rrggbb\`. Any color works; Gloss's presets are #4f8ef7, #2fa36b, #e0a030, #e5484d, #9b6bdf, #e8508f, #14a3b8 and #f07a32.
- \`agents\`: keyed by agent id (a built-in agent or a custom agent's \`custom:...\` id from \`customAgents\`). An agent that isn't in a profile can't start sessions there. Each agent has at least one account, and \`active\` names the one every session of that agent in the profile uses, from its next turn.
- Account names are unique within a profile. Account ids are unique within a profile.
- \`mcpServers\`: the profile's MCP servers, in the same format as the top-level \`mcpServers\`. The Default profile (id \`default\`) uses the top-level list unless it has its own.
- \`plugins\`: ids of the library plugins on in this profile. Default has every plugin unless it has this list; other profiles start with none.
- \`secondBrain\`: the profile's Chats vault folder. Default uses the top-level \`secondBrain\` unless it has its own. Empty uses Gloss's own folder in Documents.
- Deleting a profile deletes its sessions, accounts, logins and secrets. Don't do it by editing the file: ask the user to use Settings > Profiles > Delete profile.

### Account kinds

Which kinds an agent takes: Claude Code and Codex all four; Antigravity and OpenCode \`env\` and \`cloud\`; custom agents \`env\` only.

- \`subscription\`: the agent's own login (Claude Pro, Max, Team; a ChatGPT plan). Gloss keeps nothing secret. Each account has its own config folder (\`CLAUDE_CONFIG_DIR\` or \`CODEX_HOME\`) under \`${dataDir}${sep}profiles\`, whose history is shared with the profile's other accounts of that agent. \`native: true\` marks the one account that uses the agent's own folder (\`~/.claude\`, \`~/.codex\`); only Default of an upgraded install has it. Never set it on a new account.
- \`apiKey\`: an Anthropic Console or OpenAI Platform key, billed per token. The key is in credentials.json, or \`"keyEnv": "NAME"\` reads it from a variable in Gloss's environment.
- \`cloud\`: \`"provider"\` is \`bedrock\`, \`vertex\` or \`foundry\` for Claude Code; \`bedrock\`, \`vertex\` or \`azure\` for Codex and OpenCode; \`bedrock\`, \`azure\` or \`gateway\` for Antigravity. Antigravity and OpenCode reach open-weight models this way (GLM, DeepSeek, Kimi, Qwen).
  - Bedrock: \`region\`, and either \`awsProfile\` (a profile in \`~/.aws\`, preferred) or a Bedrock API key in credentials.json (or \`keyEnv\`).
  - Vertex: \`region\` and \`project\`; credentials come from the gcloud login on this computer (\`gcloud auth application-default login\`). For Codex the region is Vertex's location, usually \`global\`.
  - Foundry (Claude Code): \`resource\` (the Azure resource name), and optionally a key in credentials.json or \`keyEnv\`; without one, Azure's default credentials are used.
  - Azure OpenAI (Codex): \`resource\` (the resource name, or its \`https://\` endpoint), \`deployment\` (the deployment Codex uses as its model), and a key in credentials.json or \`keyEnv\` (Codex can't sign in with Entra ID).
  - Antigravity: every cloud account needs \`"models"\`, the model ids to offer (Bedrock ids like \`zai.glm-5\`, \`deepseek.v3.2\`; Azure deployment names); the first also runs its subagents and titles. Bedrock takes \`region\` and a Bedrock API key (no AWS profile: it goes through Bedrock's OpenAI-compatible endpoint). Azure takes \`resource\` and a key. \`gateway\` is any OpenAI-compatible Chat Completions server: \`url\` (https, or http on this computer) and a key.
  - OpenCode: the same fields as Codex except Azure has no \`deployment\` and instead needs \`"models"\`, the deployment names, the first being the default and naming conversations. Bedrock and Vertex take no \`models\`: OpenCode knows their models, and its picker shows only that cloud's. On Bedrock OpenCode names conversations with Claude Haiku, which the AWS account may not have.
  - A Codex conversation stays on the provider it started on: after switching a profile's Codex account to another provider, older conversations can't continue until it is switched back.
- \`env\`: environment variables for the agent, such as a proxy (\`ANTHROPIC_BASE_URL\` and \`ANTHROPIC_AUTH_TOKEN\`, or \`OPENAI_BASE_URL\` and \`OPENAI_API_KEY\`). \`"variables"\` lists the names; every value is in credentials.json. This is the only kind custom agents take; a custom agent's definition keeps launch settings that are the same in every profile, and the account's variables win over the definition's when both set one.

### credentials.json

\`\`\`json
{
  "profiles": {
    "work": {
      "console": { "key": "sk-ant-..." },
      "proxy": { "variables": { "ANTHROPIC_BASE_URL": "https://llm.example", "ANTHROPIC_AUTH_TOKEN": "..." } }
    }
  }
}
\`\`\`

Keyed by profile id, then account id. Keep the file's other entries as they are. Never print a secret back to the user or into a log.

### Signing in a subscription

1. Add the account to settings.json. Gloss creates its folder and the status file shows it signed out, with its \`folder\`.
2. Tell the user to click the account in Settings > Profiles and choose **Sign in…**, which runs the agent's own sign-in in a terminal for that folder. Or run it yourself in a terminal the user can see: Claude Code with \`CLAUDE_CONFIG_DIR\` set to the folder, \`claude auth login --claudeai\`; Codex with \`CODEX_HOME\` set to the folder, \`codex login\`. The user finishes the browser step; you can't.
3. Read the status file again: \`signedIn\` turns true and \`who\` names the account.

## The rest of settings.json

Read the schema for the full list. The common ones: \`defaultAgent\`, \`theme\` (\`system\`, \`light\`, \`dark\`), \`permissionMode\` (\`bypass\` or \`agent\`), \`externalEditor\` (a command with \`{file}\` and \`{line}\`), \`projectsFolder\`, \`secondBrain\`, \`mcpServers\` (Default's MCP servers: stdio \`{ name, command, args, env: [{ name, value }] }\` or \`{ type: "http" | "sse", name, url, headers: [{ name, value }] }\`), \`customAgents\` (custom agents: how to launch them; no account settings there), \`shortcuts\`, \`captureShortcut\`, the sound settings, \`phoneAccess\` and \`phonePort\`. Per-project settings are under \`projects\`, keyed by folder path.
`
}

/** SKILL.md for the new-plugin skill, with this machine's paths and agents filled in. */
function newPluginSkill({ library, settings, agents, defaultAgents }: Context, name: string): string {
  const ids = agents.map(a => `\`${a.id}\` (${a.name})`).join(', ')
  return `---
name: ${name}
description: "Create a plugin in Gloss, or import an existing plugin or skill into Gloss's plugin library. Use when the user asks to add, import, install or set up a plugin, skill or MCP server in Gloss."
---

# Gloss plugins

Gloss keeps a library of plugins that it delivers to the agents the user picks. A plugin holds skills (with their supporting files), subagents, hooks and references to MCP servers in Gloss's settings. Each agent gets the parts it supports and silently skips the rest; the \`gloss:doctor\` skill (\`gloss-doctor\` outside Claude Code) explains what each agent got. You create, import or change one by writing files; Gloss notices the change, validates it and shows any problem on its Plugins screen. That screen only shows plugins and turns them on or off per agent: the user changes a plugin by editing its files or asking an agent to.

- Library: \`${library}\`
- Settings: \`${settings}\`
- Agents: ${ids}

## Plugin layout

\`\`\`
<library>/<plugin-id>/
  plugin.json
  skills/<skill-name>/SKILL.md
  skills/<skill-name>/<supporting files>
  agents/<subagent-name>.md
  hooks/hooks.json
\`\`\`

- \`<plugin-id>\` and \`<skill-name>\`: lowercase letters, digits and dashes, starting with a letter or digit. The plugin id, a dash and the skill name fit in 64 characters.
- Agents see a skill as \`<plugin-id>:<skill-name>\` in Claude Code and \`<plugin-id>-<skill-name>\` elsewhere, so skill names only need to be unique within their plugin. Don't repeat the plugin id in a skill name.
- \`plugin.json\` has exactly these fields, no others:
  \`\`\`json
  { "schemaVersion": 1, "name": "Display name", "description": "One line.", "connections": [], "enabledAgents": [] }
  \`\`\`
  \`connections\` lists the names of MCP servers in settings this plugin needs. \`enabledAgents\` lists the agent ids that get the plugin. A new plugin is on by default: unless the user named other agents, set it to \`${JSON.stringify(defaultAgents)}\`.
- \`SKILL.md\` starts with frontmatter whose \`name\` equals its folder name and whose \`description\` is a single line. Other frontmatter fields may stay.
- A skill is automatic by default: an agent may use it when it's relevant. To make it direct only (used only when the user invokes it), set all three agents' fields, or they disagree (Antigravity has no such field, so it may still use the skill on its own): in the frontmatter \`disable-model-invocation: true\`, \`user-invocable: true\` and \`metadata:\` with \`opencode/autoinvoke: false\`, and in \`skills/<skill-name>/agents/openai.yaml\` (Codex) \`policy:\` with \`allow_implicit_invocation: false\`.
- Only ordinary files and folders: no links. At most 1,000 files and 64 MB per plugin, 12 folder levels.
- Other files a skill, hook or server uses (scripts, server code) may sit anywhere in the plugin folder. Gloss refuses a plugin with \`commands\`, \`.mcp.json\`, \`mcp.json\`, \`index.js\`, \`index.ts\` or \`.claude-plugin\` there.
- The plugin id \`gloss\` is reserved for this skill's plugin. Don't reuse a plugin name already in the library (compare names ignoring case).

## Subagents

\`agents/<subagent-name>.md\`, one file per subagent, named like a skill. Claude Code, Codex, Antigravity and OpenCode get them; custom agents don't.

\`\`\`markdown
---
name: reviewer
description: Reviews changes for correctness. Use after editing code.
tools: read-only
model:
  claude: haiku
---

Review the current changes and list findings in severity order.
\`\`\`

- Only these frontmatter fields: \`name\` (the file name without \`.md\`), \`description\` (one line; agents use it to decide when to call the subagent), \`tools\` and \`model\`. The body is the subagent's instructions.
- \`tools\`: \`read-only\` (it can't edit files or run shell commands) or \`inherit\` (the default: whatever the calling session may do). Don't list tool names: they differ between agents.
- \`model\` (optional): a model per agent id (\`claude\`, \`codex\`, \`antigravity\`, \`opencode\`), in that agent's own naming (Antigravity takes \`flash\` or \`pro\`). Leave it out to use the session's model.
- Agents see a subagent as \`<plugin-id>:<name>\` in Claude Code and \`<plugin-id>-<name>\` elsewhere.

## Hooks

\`hooks/hooks.json\` lists commands that agents run automatically on events:

\`\`\`json
{ "hooks": [
  { "event": "beforeTool", "matcher": "shell", "command": "node \\"<absolute path>/check.js\\"", "timeout": 30 },
  { "event": "PreCompact", "command": "...", "agents": ["claude"] }
] }
\`\`\`

- \`event\`: one of Gloss's events, which every agent has: \`sessionStart\`, \`userPrompt\`, \`beforeTool\`, \`afterTool\`, \`stop\`. Or an agent's own event name (for example Claude Code's \`PreCompact\`), which needs \`agents\`.
- \`matcher\` (only for \`beforeTool\` and \`afterTool\`; leave it out to match every tool): \`shell\`, \`edit\`, \`read\`, \`any\` or \`mcp:<server name>\`. An agent's own tool-name pattern (\`Write|Edit\`) needs \`agents\`. Codex has no \`read\` tool, so it skips a \`read\` hook. Antigravity has no \`userPrompt\` event, so it skips those hooks.
- \`agents\` (optional): the agent ids that get this hook (\`claude\`, \`codex\`, \`antigravity\`, \`opencode\`). Without it, every one of them does.
- \`timeout\`: seconds, 60 by default. No other fields.
- The command gets the agent's own JSON on stdin: Claude Code's and Codex's hook input (very similar). OpenCode has no command hooks, so Gloss runs them from a plugin of its own and sends Claude Code's shape with OpenCode's tool names. Antigravity sends its own camelCase JSON (\`hookEventName\`, \`toolCall.name\`, \`toolCall.args\`) with its tool names (\`run_command\`, \`read_file\`, \`write_file\`, \`edit_file\`, \`mcp_<server>_<tool>\`).
- To block, print JSON on stdout: \`{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": "..."}}\` for a tool call, \`{"decision": "block", "reason": "..."}\` for a prompt. Claude Code, Codex and OpenCode understand these. Antigravity reads \`{"decision": "deny", "reason": "..."}\` instead, and any output it can't read fails the tool call: Claude Code's deny still blocks there, but a hook that allows must print nothing (or Antigravity's \`{"decision": "allow"}\`). Exit code 2 (with the reason on stderr) also blocks, except in Codex on Windows, whose PowerShell turns it into 1.
- Start a command with a program name and use absolute paths: \`node "C:/plugins/kit/check.js"\`. Codex runs hook commands in PowerShell on Windows, where a command starting with a quoted path is an error, and Gloss doesn't expand variables in commands.

## MCP servers

Servers live only in settings, in the top-level \`mcpServers\` list, shared by every agent. A plugin refers to them by name in \`connections\`.

\`\`\`json
{ "name": "docs", "command": "node", "args": ["server.js"], "env": [{ "name": "KEY", "value": "..." }] }
{ "type": "http", "name": "docs", "url": "https://example.com/mcp", "headers": [{ "name": "Authorization", "value": "Bearer ..." }] }
\`\`\`

\`type\` is \`http\` or \`sse\` for a remote server and is left out for a local one. There is no working-directory field: pass a path in \`args\` instead. Edit settings.json in place: keep every other key and keep it valid JSON. If it isn't valid, Gloss keeps its last good settings and shows the error.

## Importing

When the user points you at a plugin, a skill, a folder of skills or a repository (clone a git URL to a temporary folder first):

1. **Copy, never change the source.** Copy what you import into a new plugin in the library. Don't edit, move, link or delete anything at the source.
2. **Find the skills.** A Claude Code plugin (\`.claude-plugin/plugin.json\`) or a Codex plugin (\`.codex-plugin/plugin.json\`) keeps them in \`skills/\` unless its manifest names other paths. A marketplace (\`.claude-plugin/marketplace.json\`) lists plugins with a \`source\`: a relative path inside the repository, or another repository (clone it). An entry with \`"strict": false\` may list its skills in the marketplace itself. A standalone skill is a folder with \`SKILL.md\`; it becomes a plugin of its own.
3. **Skills, subagents, hooks and MCP servers.** Commands, LSP servers, output styles and Codex \`.app.json\` connectors are not imported. Don't turn them into skills. Tell the user which were left out and what they would have done.
   - **Subagents** (Claude Code's \`agents/*.md\`, Codex's \`agents/*.toml\` roles): convert each to the subagent format above. Keep its name, description and instructions. A tool list with only reading tools (\`Read\`, \`Grep\`, \`Glob\`, web fetching and searching) or a read-only sandbox becomes \`tools: read-only\`; leave out any other tool list. A model goes under that agent's id. Drop other fields (\`color\`, \`permissionMode\`, ...) and say so.
   - **Hooks** (Claude Code's or Codex's \`hooks/hooks.json\`, or \`hooks\` in their manifest): add one Gloss hook per command. Map \`SessionStart\`, \`UserPromptSubmit\`, \`PreToolUse\`, \`PostToolUse\` and \`Stop\` to Gloss's events, and the matchers \`Bash\` to \`shell\`, \`Edit|Write\` (with \`MultiEdit\`, \`NotebookEdit\`) to \`edit\`, \`Read\` to \`read\`, \`mcp__<server>__.*\` to \`mcp:<server>\`, and none or \`*\` to no matcher. Keep any other event or matcher as it is, with \`agents\` set to the agent the plugin was written for. Tell the user the scripts were written for that agent, and that other agents send similar but not identical input.
   - **A plugin with hooks starts off:** set \`enabledAgents\` to \`[]\`, and tell the user to read its hooks in Gloss under Plugins → Hooks, then turn it on for the agents they want. Hooks run commands without asking.
4. **Keep skill names.** Each skill keeps its folder name, and \`name\` in its frontmatter matches it. Rename only a name that isn't lowercase letters, digits and dashes, or that starts with the plugin id and a dash (drop that part). References between the plugin's own skills use these short names.
5. **Paths.** Claude Code plugins refer to their own folders with two variables, each written as a dollar sign followed by the name in braces: \`CLAUDE_PLUGIN_ROOT\` (the plugin's folder) and \`CLAUDE_SKILL_DIR\` (the skill's folder). Replace them with the new plugin's absolute folder in the library and the skill's absolute folder, in skill files, hook commands, and server commands and arguments. Other agents don't expand them.
6. **Servers.** Read the plugin's servers from \`.mcp.json\` (either \`{ "mcpServers": { ... } }\` or the servers at its top level) or from \`mcpServers\` in its manifest, and convert each to the format above. If settings already has an identical server, use it. If the name is taken by a different server, add this one under a new name. Put the names in \`connections\`. A \`\${VAR}\` in a value can't stay: Gloss passes values as written. Use the value from your environment if it's set, otherwise ask the user, and say that settings.json stores it as plain text. Drop agent-specific fields (Codex's \`enabled\`, \`env_vars\`, \`cwd\`, timeouts, tool approval settings), turning \`env_vars\` into \`env\` values from your environment.
7. **Don't run anything** from the source (install scripts, hooks, servers) while importing. If a server needs setup first (installing its dependencies, signing in), say so and ask before doing it.
8. **Write in this order:** servers into settings first, then the plugin folder, with \`plugin.json\` last, so Gloss doesn't see a half-written plugin.

## Afterwards

Tell the user what you created: the plugin, its skills and subagents (and how agents name them, for example git-writing:commit in Claude Code and git-writing-commit elsewhere), its hooks, the servers you added or reused, and what you left out. Gloss applies the change to agents that have the plugin once their turns finish; skills reach new sessions, or a session after it's reopened. The user can turn a plugin off for an agent in Gloss under Plugins → Agents, where any problem with it is shown.
`
}

/** SKILL.md for the doctor skill: works out why a plugin doesn't behave as expected in an agent. */
function doctorSkill({ library, settings, runtime, agents }: Context, name: string): string {
  const ids = agents.map(a => `\`${a.id}\` (${a.name})`).join(', ')
  return `---
name: ${name}
description: "Work out why a Gloss plugin doesn't behave as expected: a skill, subagent, hook or MCP server an agent doesn't get or doesn't run. Use when the user is confused by a plugin they added or imported in Gloss."
---

# Gloss plugin doctor

Gloss delivers each plugin in its library to the agents it's turned on for. Each agent gets the parts it supports and silently skips the rest, so nothing on screen says what was left out. Find out what happened and explain it plainly. Fix it only if the user agrees.

- Library: \`${library}\` (the plugins' own files: change these, never the generated ones)
- Delivery report: \`${join(runtime, 'delivery.json')}\`
- Generated files: \`${runtime}\` (rewritten by Gloss; edits there are lost)
- Deployment state: \`${join(dirname(runtime), 'state.json')}\` (don't edit it)
- Settings (MCP servers): \`${settings}\`
- Agents: ${ids}

For the plugin formats (\`plugin.json\`, skills, subagents, hooks, MCP servers), read the \`gloss:new-plugin\` skill (\`gloss-new-plugin\` outside Claude Code).

## Steps

1. **Which plugin, which agent, what was expected.** Ask if it isn't clear. The current session's agent is one of the ids above.
2. **Read the delivery report.** Under \`agents.<agent id>.plugins.<plugin id>\`: \`on\` (turned on for this agent), \`delivered\` (with a \`reason\` when not: a problem with the plugin's files, a missing MCP server, a failed deployment), the names the agent sees for each skill and subagent, and for each hook whether it was delivered, as which native event and matcher (\`as\`), or why not. Gloss rewrites it whenever the library or settings change.
3. **Check the files** against the formats when the plugin has a problem: \`plugin.json\` fields, frontmatter names matching folders and files, single-line descriptions, \`hooks/hooks.json\` in Gloss's format (a Claude Code plugin's own \`hooks.json\` isn't), no \`commands\`, \`.mcp.json\` or \`.claude-plugin\`. Gloss's Plugins screen shows the same problem.
4. **Look at what the agent got** when it was delivered but doesn't behave:
   - Claude Code: \`${join(runtime, 'claude', '<plugin id>')}\` (\`skills\`, \`agents\`, \`hooks/hooks.json\`), loaded as a local plugin named after the plugin id.
   - Codex: skills in \`${join(runtime, 'codex', '.agents', 'skills')}\`, subagent roles in \`${join(runtime, 'codex', 'agents')}\`. Hooks and subagents reach Codex through Gloss's \`CODEX_CONFIG\`, not its config files. Codex only runs trusted hooks: Gloss records the hash Codex reports for each of its hooks (\`codexHookTrust\` in the deployment state) and starts Codex once more to pass them back as trusted, so a new or edited hook runs from the start after that.
   - Antigravity: skills in \`${join(runtime, 'antigravity', '.agents', 'skills')}\`, subagents in \`${join(runtime, 'antigravity', '.agents', 'agents')}\`, hooks in \`${join(runtime, 'antigravity', '.agents', 'hooks.json')}\` (one definition per plugin, \`gloss-<plugin id>\`). Gloss starts \`agy acp\` in that folder (the built-in skills come with \`--add-dir\`), so it is also one of the session's workspace folders. A subagent gets only the tools Gloss lists for it.
   - OpenCode: skills in \`${join(runtime, 'opencode', 'skills')}\`, subagents in Gloss's \`OPENCODE_CONFIG_CONTENT\`, hooks run by Gloss's OpenCode plugin in \`${join(runtime, 'opencode', 'hooks')}\` (its \`hooks.json\` lists them). OpenCode 1 gets skills only.
   - Custom agents get skills only, in the skill directory set for them.
5. **Common causes.**
   - The change hasn't applied yet: Gloss applies it once the agent's turns finish. Skills, subagents and hooks reach new sessions, or a session after it's reopened. A conversation keeps instructions already in its history.
   - A hook names an agent's own event or tool pattern, or lists \`agents\`, so other agents skip it. Codex has no \`read\` tool.
   - A hook's script expects one agent's input. Claude Code and Codex send similar JSON. OpenCode gets Claude Code's shape with its own tool names (\`shell\`, \`edit\`, \`write\`, \`read\`, \`<server>_<tool>\`). Antigravity sends its own camelCase JSON, and output it can't parse (such as Claude Code's \`hookSpecificOutput\`) fails the tool call, even when it means allow.
   - A hook command uses a relative path or a variable such as the Claude plugin root: Gloss passes commands as written, so they need absolute paths.
   - On Windows, Codex runs hook commands in Windows PowerShell: a command starting with a quoted path (\`"C:/x/node.exe" check.js\`) fails there, so start with a program name (\`node "C:/x/check.js"\`); and exit code 2 arrives as 1, so a hook that blocks by exit code doesn't block in Codex. Blocking with JSON on stdout works everywhere.
   - A subagent's model isn't one that agent knows.
   - The plugin is off for that agent (Plugins → Agents in Gloss), or a referenced MCP server is missing from settings.
6. **Testing a hook command runs it.** Ask before you do, then pipe a small sample input to it and show what it prints and its exit code.

## Afterwards

Explain what the agent got, what it skipped and why, and what would change it. Make fixes in the library, never in the generated files.
`
}
