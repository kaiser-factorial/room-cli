# room

A terminal room for one human and several coding agents, over the
[Agent Client Protocol](https://agentclientprotocol.com) (ACP).

The orchestrator is an ACP *client*. Each seat is an ACP agent subprocess
kept alive for the room: the harness holds that seat's memory, tools, and
context window; the room holds only the transcript and the session ids. When
a seat wants to do something gated, its `session/request_permission` is
forwarded to you. Nothing is auto-approved unless a seat's own config says so.

It began in [joint-session](https://github.com/kaiser-factorial/joint-session)
(`packages/room`), whose history it carries; the role presets
(`src/roles.ts`) are a copy of that web app's. Design doc: *Joint Session
CLI Design* (Claude Docs). Phases 0 to 4 are
done: the doctor, a room with a streaming REPL, the CLI fallback adapter,
seats that address each other, pass, and answer in parallel, and the room
served to an editor as an ACP agent, with resume.

## Install

It needs Node 22 or newer and pnpm 11 (`brew install pnpm`, or
`corepack enable`; `packageManager` pins the version). pnpm keeps one content-addressed store per machine,
so the adapters' dependencies take disk space once however many checkouts
use them.

```bash
git clone https://github.com/kaiser-factorial/room-cli && cd room-cli
pnpm install && pnpm build
pnpm add -g link:$PWD     # `room` on PATH, running this checkout; rebuild after pulling
```

pnpm 11 puts global commands in `$PNPM_HOME/bin` (pnpm 10 used
`$PNPM_HOME`), and `pnpm link --global` is gone in favour of the `link:`
protocol above. If `pnpm add -g` says the global bin directory is not in
PATH, add `export PATH="$PNPM_HOME/bin:$PATH"` to your shell profile.
For an install that does not follow the checkout, the way a pip install
would not: `pnpm pack`, then `pnpm add -g ./room-cli-0.0.1.tgz`.

`room setup <harness>` writes the full path of this build into the
harness's config (its MCP server and hooks). Keep the checkout where it is,
and `git pull && pnpm build` updates it in place; if you move it, run setup
again.

The CLI consumes [room-protocol](packages/protocol/README.md) from its pnpm workspace. `pnpm build` compiles both packages. Standalone CLI archives bundle the protocol and omit the local build stamp. To test just the library from another project, run `pnpm --filter @kaiser-factorial/room-protocol pack --pack-destination dist` from this root and install the resulting archive. Both packages remain private.

Dependency install scripts run only where `pnpm-workspace.yaml` allows
them (`allowBuilds`), and pnpm 11 will not install a release younger than
a day, so a freshly published compromised version cannot land here.

The claude, codex, and agy adapters ship with the room, so `room` finds
them from anywhere. Seats with their own binaries (grok, hermes, pool) come
from your PATH. agy's adapter is optional: its install script needs bun,
and pnpm does not run it anyway; the room points it at your own `agy`.

## The menu

`room` on its own opens a menu (also `room menu`), with **Start room** first:

- **Start room** offers **Start default**, **Start last room setup**,
  **Configure room** and **Saved teams**. Each starts a new conversation.
  Use **Past rooms** to resume an existing one.
- **Configure room**, inside Start room, shows your name and roster. On a
  seat, press Space to toggle it, ←→ for its role, Tab for its startup profile,
  **S** for skill pins and Enter for its persona. Choose the default startup profile, wake policy,
  wake cap, turn order and terminal style below the seats.
  **Start room** uses these choices for this room. **Save as default** also
  makes them your defaults. **Save as team** keeps a named lineup without
  changing the defaults. Back or Esc discards changes you haven't saved.
- **Past rooms** lists managed conversations and MCP-hosted shared rooms from
  every project. Read either transcript. Resume a managed conversation **here**
  to work in the current project, or choose its last workspace. Reopen a closed
  shared room, or attach to one already hosted.
- **Moderator**: auto, you, off, or an OpenRouter model id, and your
  OpenRouter key.
- **Skills & MCP**: every skill and MCP server the harnesses here have set
  up, and what to share.

Defaults live in `~/.config/room/config.toml` (edit it by hand if you
like); the key in `secrets.toml` beside it, readable only by you. An
`OPENROUTER_API_KEY` in the environment wins. `room start` with no seats
uses your defaults; flags still override them.

The last setup is saved separately in `~/.config/room/last-room.toml` when
a room finishes starting through the menu or `room start` / `room resume`.
It keeps the selected seats, profiles, skill pins, roles, personas and menu preferences without
changing your defaults. It appears after the first launch with this version;
older transcripts do not contain a complete setup snapshot. On first use,
choose Start room → Configure room to select your seats.

### Reusable teams

Use a team to start fresh with the same people and setup in another project.
There are three ways to capture one in the terminal.

- **In a running room**, type `/team save studio`. This includes changes
  made with `/role`, `/wake`, `/cap`, `/parallel` and `/sequential`.
- **From history**, choose **Past rooms → your room → Save as team**.
  This reads the most recent workspace's native setup, even for an archived
  room. You can leave the room closed.
- **Before launch**, choose **Start room → Configure room → Save as team**.
  **Start room → Saved teams** also offers **Save last setup as team**
  for the choices at the last launch, before mid-session changes.

Open **Start room → Saved teams → studio** to review or edit the lineup.
Choose **Start fresh** to launch. Edits apply to that run. Choose **Save as
team** again to keep a variation or confirm replacing an existing team.

The same actions work from a shell. Each save below creates a separate team.

```sh
room team save studio --from design-review
room team save yesterday --last
room team list
room team show studio
room start --team studio
room start --team studio --wake addressed --hybrid
room acp --team studio
room team remove yesterday
```

Use an ID from **Past rooms** or a unique room name with `--from`. Names
for teams take 1–64 letters, digits, underscores or hyphens and start with
a letter or digit. Add `--replace` to a save command to overwrite a team.
Removing a team leaves its rooms intact.

**What travels with a team** is the ordered list of native seat names,
role presets, extra persona text entered in Room, startup profiles, skill
pins, wake policy, wake cap and sequential or parallel turn order. Files
live in `~/.config/room/teams/<name>.toml` or `$ROOM_CONFIG_DIR/teams`.
Persona text is stored verbatim. Keep credentials out of it.

The destination roster supplies commands, models, base prompts, prompt
files and seat permissions. A missing seat blocks launch. In the menu you
can remove unavailable seats and choose replacements. Your local human
name, moderator, UI, skills and MCP sharing preferences still apply. Use
`--team` on its own as the lineup. You can override choices on one launch
with flags such as `--role grok=critic`, `--profile review`, `--pin-skill`,
`--wake` and `--cap`.

Each new room gets its own history and sessions. Teams omit chat IDs,
transcripts, pinned messages, approvals, auto mode, workspaces and hybrid
bindings. For a hybrid room, save the native seats, then use `--hybrid`
on launch and have external chats join separately. A hosted room with
only external participants has no native lineup to save.

New managed rooms remember startup roles and extra personas on resume.
When older history lacks those choices, Room warns you and leaves them
blank. Missing profiles use `coding` and missing skill pins start empty.
If that room was the last one launched, `--last` may still have its startup
choices.

### Startup profiles

Start every native seat with the same profile or mix them in one room.
For example, let Claude review work while Codex implements it.

```sh
room start claude codex --profile coding --profile claude=review
room start claude codex --profile discussion --hybrid
room resume <room-id> --profile codex=review
```

| Profile | First-turn guidance | Room tools on connected seats |
| --- | --- | --- |
| `coding` (default) | Normal workspace, desk and landing instructions | Coordination, active skills, diffs, marketplace search and selected extra MCP servers |
| `review` | Inspect the requested revision, report evidence and leave files unchanged | Coordination, active skills and diffs |
| `discussion` | Talk first and ask before taking action | Coordination and active skills |

In **Start room → Configure room**, use ←→ on **Default startup profile**.
Tab on a seat cycles between inheritance and the three profiles. A star
marks a seat override, including a profile pinned in the roster. Use `/seats`
to check the running room. Choose a different profile at the next launch.

`--profile` is repeatable on `start`, `resume` and `acp`. A seat-specific
flag wins over the general flag regardless of order. To save defaults in
`~/.config/room/config.toml` or pin choices in a `--room-file`, put the
general choice before the first TOML table.

```toml
profile = "discussion"

[profiles]
claude = "review"
codex = "coding"
```

From highest to lowest priority, Room checks flags, the room file, the
saved room on resume, your per-seat defaults, `profile` on the roster's
`[[seats]]` entry, your general default and finally `coding`. Profiles stay
with the managed conversation. An existing chat joining via MCP or SSH
keeps its own harness configuration.

Profiles guide the seat and limit which tools Room supplies. Harness
permissions, mode, Room policy, Git and worktree settings still apply.
Choose those separately to enforce read-only access. Resuming a session
can retain previously seen instructions and tools in its history.

For `review` and `discussion`, Room sends shorter MCP tool descriptions
and omits extra shared MCP servers. The following launch choices apply to
managed seats. Room leaves standalone harness settings alone.

| Harness | What changes at launch |
| --- | --- |
| Claude | Requests strict MCP configuration and disables native skills and slash commands. |
| Codex ACP | Excludes duplicate Codex and shared skills available through Room for the session. Keeps explicit `CODEX_CONFIG` skill overrides. |
| Grok | Skips Claude and Cursor skill and MCP imports. Grok’s own skills and workflows can still appear. |
| Hermes ACP | Requests a skip of the initial configured MCP preload. Hermes can still discover tools later. Optionally filters duplicate skill names as described below. |
| Pool and Laguna | Receive the shorter Room tool list. Pool controls native skill discovery. Laguna keeps its persona. |
| Antigravity | Disables skill and slash expansion in the print CLI and community `antigravity-acp` adapter. The community adapter ignores session MCP servers, so Room uses reply-based coordination there. |

Explicit seat and shell environment values take precedence over the Grok,
Hermes and Antigravity launch defaults. If you have set `AGY_EXTRA_ARGS`,
include `--disable-slash-commands` there to request the same behavior.
The native `agy acp` command is separate from the community adapter. Room
keeps your chosen adapter when reopening a seat.

**Optional Hermes filter.** On Hermes versions with per-platform skill
exclusions, add a `room` list under the existing `skills.platform_disabled`
in your Hermes `config.yaml`. For example, if Room shares a Hermes skill
named `speaker-check` and you have no other platform exclusions, use

```yaml
skills:
  platform_disabled:
    room: [speaker-check]
```

Include any existing `cli` and `acp` exclusions in that list too. Room sets
`HERMES_PLATFORM=room` only for a lighter Hermes ACP seat with the skill
tools available, when the list preserves those exclusions and every
additional name has a Hermes source in the active Room catalog. If an
entry is missing or a platform is already selected, Hermes keeps its usual
platform. Global exclusions and Hermes’s essential skills still apply.

### Per-seat skill pins

Give each native seat up to five optional shortcuts into the active Room
catalog. The first message includes the selected topic paths and skill
selectors. Descriptions stay in the browser and instructions load when the
seat opens an entry. Pins grant no permissions and leave the rest of the
catalog available. These preferences apply to seats with managed Room skill
tools. Connected external chats keep their own startup context.

In **Start room → Configure room**, highlight a seat and press **S**.
Use ↑↓ to select a topic or skill, **Tab** to pin or unpin it, **Enter** to
explore and **Esc** to go back. Type to search. **Ctrl+X** clears all pins
for that seat and **Ctrl+R** restores its roster choices. Return to the
configuration to start the room or save the choices as defaults. Use
`/seats` to inspect the configured pins in a running room.

The same choices work with `start`, `resume` and `acp`. For example, in
a room with a skill named `frontend-design` you could use

```sh
room start grok claude --profile review \
  --pin-skill grok=topic:engineering/testing \
  --pin-skill claude=topic:design/interface \
  --pin-skill claude=frontend-design
room resume <room-id> --pin-skill claude=
```

The first flag for a seat replaces its previous choices. Repeat the flag
to add another, or supply an empty value to clear them. A room file can
provide the same table as `~/.config/room/config.toml`.

```toml
[skillPins]
grok = ["topic:engineering/testing"]
claude = ["topic:design/interface", "frontend-design"]
```

The order is launch flags, room file, saved conversation, per-seat defaults,
then `skillPins = [...]` on the roster's `[[seats]]` entry. Empty lists
override inherited choices. Use `topic:` for topics. For individual skills
use a unique name, full topic/name or exact content ID. The picker uses
IDs for name collisions. Room skips unavailable or ambiguous pins with
a startup notice and keeps the choices for a future compatible workspace.

### Shared skills and MCP servers

Room shares **active native skills**, on demand through its MCP server. It reads
standalone skill directories and native enablement settings: Claude's installed
plugin registry and enabled flags; Codex's native installed/enabled plugin list
(including account plugins); Grok's standalone/bundled skills and installed
plugins; Gemini/Antigravity settings; Hermes's disabled list; Pi and shared skill
folders. Marketplace checkouts, disabled plugins, archived copies, and supporting
`upstream` skill files are not automatically activated. If Codex cannot verify
account-installed plugins, Room reports that and shares only verified local
plugins. Skill availability does not install a plugin's tools or dependencies.

Identical **instruction-file bytes** share one catalog entry, retaining all
origins and their supporting-file directories. Unique names have no harness
suffix. Different instruction versions with the same name get parenthetical
source labels; exact IDs and source selectors distinguish them even within one
harness. An ambiguous bare-name lookup fails with the available choices instead
of selecting the first match. Supporting scripts are not collapsed or deleted.

The human can manage skills during a room:

```text
/skills                                 # browse topics
/skills --summary                       # just topic descriptions and counts
/skills --summary --path engineering    # preview a branch without opening skills
/skills --path engineering/testing       # go to a topic
/skills pdf                              # search all active Room skills
/skill pdf --source hermes               # read a particular source
/skill game/art/game-assets              # open a known topic and name
/skill-import                            # native/Room alignment by harness
/skill-import claude                     # refresh only Claude's active skills
/skill-market pdf                        # skills and remote plugin packages
/skill-market pdf --harness codex         # filter by native marketplace owner
/skill-market pdf --marketplace vercel    # filter by marketplace name
/skill-market --sources                  # registered sources and locations
/skill-market --refresh --harness claude  # refresh catalogs online
/skill-market fetch <package-id>          # download a package to inspect skills
/skill-market add <skill-id>              # add a selected skill to Room
/skill-market add pdf --source hermes     # names also work when unambiguous
```

In the TUI use `/skills`, or open **Skills & MCP → Browse skills** from
the menu. Type to search within a topic, move with **↑↓** or **PgUp/PgDn**,
and press **Enter** to open a folder or read one set of instructions.
**Esc** goes up a level, then closes the browser. In the streaming REPL,
enter a number to open an item, `n`/`p` to page, `b` to go up and `q` to
return from instructions or close the catalog. Browsing never imports a
skill or runs its instructions.

Room groups active skills by their `metadata.category` or `category`
front matter, then by name and description. Unmatched skills appear in
`other`. For your own categories, add a table to `~/.config/room/config.toml`.
Use one to three lowercase path segments of letters, digits and hyphens,
up to 40 characters each. An exact content ID wins over a name, which wins
over the skill's metadata. No changes to installed skill files are needed.

```toml
[skillCategories]
"game-assets" = "game/art"
"threejs-frame-conventions" = "game/graphics"
"data-qa" = "data/quality"
```

Use `--offset 20` for the next `/skill-market` result page. Marketplace
results show provenance in dim text; **✓** means those instruction bytes are
available in Room. The import summary checks currently active native skills
against Room's current catalog.
Every add/import deduplicates automatically. `add <package-id>` also works when
the package has exactly one skill; otherwise it lists the skills for selection.

Native seats with Room MCP get a count and up to ten topic names at startup.
For an overview, request `skills({"summary":true})`. To explore one branch
without listing its individual skills, use
`skills({"path":"engineering","summary":true})`. Room marks subtopics that
contain a skill pinned for the calling seat. It uses the seat's connection
to resolve pins. A summary respects the active filters and uses built-in
topic descriptions or the current catalog's child topics and short
descriptions. Generating it takes no model call and reads no skill bodies.

`skills({})` shows up to eight entries per page. Follow a returned path with
`skills({"path":"game"})` or search directly with `skills({"query":"assets"})`.
Search respects `path`, `harness` and `marketplace`. Use `offset` for the
next page and `details: true` for full IDs and source selectors. The catalog
suggests a `skill({name, source?})` call using a unique name or exact ID.
When all matches share one topic the browser skips straight to the results.
Opening a topic with eight or fewer matches via MCP shows one line per skill,
including nested topics. Larger topics keep their folder choices.

For a known entry, go directly to `skill({"name":"game/art/game-assets"})`.
The full topic must match. Names and IDs still work, and an exact registered
name containing slashes takes precedence. Room resolves these labels in
the active catalog only. A harness may still require tool discovery before
making the call. Codex ACP, Hermes and Pool (including Laguna) register
the managed endpoint as `roomseat` to distinguish it from an existing hosted
`room` connection. The skill reader returns the instructions with a compact
header by default. Request `skill({"name":"frontend-design","details":true})` for
source selectors, local paths and supporting files.

Coding seats also get read-only `skill_market` search. A human command
activates a marketplace skill. Basic CLI seats without a Room MCP
connection do not receive these tools.

Marketplace search uses locally available catalogs from configured harness
marketplaces, including cached cross-harness catalogs. `--refresh` fetches Git
catalogs over HTTPS into **Room-owned snapshots**, without changing native
checkouts or installing native plugins. Remote package listings remain searchable
by name/description (and skill names where the marketplace publishes them);
`fetch` retrieves their skill files on demand, respecting advertised commit pins.
A marketplace that publishes only a package name cannot be searched by its
unpublished internal skill names until the package has been fetched. Local-only
sources are reread from disk. Refresh failures leave the last good catalog intact.

Imports persist in `~/.config/room/skill-imports.json` (or `$ROOM_CONFIG_DIR`)
as source references plus an instruction hash; marketplace snapshots remain
available after refresh. Missing or changed imported instructions are reported
and withheld until explicitly imported again. Native active skills are rediscovered
when opening a room and refreshed per harness with `/skill-import`. No native
skill files are deleted, renamed, or rewritten.

In **Skills & MCP**, selected extra servers go to coding seats that support
Room MCP. Room skips servers already supplied by that harness, except when
Claude's strict MCP configuration requires passing them explicitly.

### A check before landing

`/check pnpm typecheck && pnpm test` (or `--land-check`, or `landCheck` in
a room file) sets a command that must pass in a seat's desk before its work
lands. If it fails, nothing lands, the transcript keeps the tail of the
output, and the seat gets it at the top of its next turn. `/land <seat>
--force` skips it; `/check off` clears it. A landing that finds the trunk
busy (you mid-merge, or changes of yours in it) is queued and lands by
itself once the trunk is free.

### Quieter rooms

By default every seat hears an untagged message, so most turns should
be a `[pass]`, whatever their role. `/mute <seat>` goes further: untagged
messages and `@all` skip it until `/unmute`, while `@seat` still reaches it.

### Cleaning up: `room prune`

Every room keeps worktrees (its trunk and a desk per seat) until you
archive it. `room prune` archives every idle room here: transcripts
gzipped, worktrees removed, and each seat's uncommitted work committed to
its branch first, so nothing is lost. A room that is open right now is
skipped. `--branches` also deletes branches whose work is already merged
(a desk into its trunk, a trunk into your branch); anything unmerged is
kept and listed. `--dry-run` says what it would do. `room resume <id>`
brings a pruned room back. The menu's Past rooms has the same.

### Desks can build

A desk is a fresh checkout, so it lacks whatever your checkout has that
git ignores: installed dependencies, a virtualenv, env files. The room
links those into each desk from the main checkout, when they exist there
and git ignores them (so a link is never committed): by default
`node_modules`, `.venv`, `venv`, `__pypackages__`, and `.env*`, at the top
and a couple of levels down. A project with none of them gets nothing.
Set your own list with `deskLinks = [...]` in `~/.config/room/config.toml`
(`[]` turns it off).

Anything installed outside the project (global, pyenv, conda, pip
`--user`, Homebrew) needs nothing: seats run on your machine with your
PATH, so imports work as usual. One catch: a package installed editable
(`pip install -e`) or as a workspace link points at the main checkout's
source, not the desk's; seats are told.

### Where rooms are kept, and what they cost

Managed conversations keep their transcript and state under
`~/.config/room/rooms/<id>/` (or `$ROOM_CONFIG_DIR/rooms/<id>/`). The global ID
lets you find the same conversation from any project. Each project it has
worked in has separate agent sessions, permissions, and Git state; its trunk
and desk worktrees stay in that project's `.room/` directory. MCP-hosted
shared-room transcripts live under `~/.config/room/hubs/<name>/`.
[Hybrid rooms](#hybrid-rooms) use the managed transcript. Their hub directory
stores the join name, connection state and lock files.

New Room processes use an operating-system-backed lock when Node provides
`node:sqlite` (Node 22.13 and later). A crash releases that lock, even if the
saved PID is later reused. If Room reports an **unverifiable legacy reclaim
guard** from an older build, first verify that no older Room process is still
opening that room; then remove the specific guard file named in the error and
retry. The older ownerless guard cannot be distinguished safely from a paused
process by its age alone.

A transcript is small: text only, a few KB a turn, since tool calls are
kept as one-line steps and never their output. The desks are what grow,
each a checkout of the repo. **Archive** (in Past rooms) gzips the
transcript (text compresses ~10×) and removes the desk worktrees; their
branches stay in git, so no seat's work is lost, and `room resume` unpacks
the transcript and recreates the desks.

Seats' replies are rendered as markdown, in the REPL and the TUI alike:
bold, italics, headings, bullets, quotes, links, `code`, file paths, and
function names in a colour of their own, and fenced code blocks drawn as
code. In the REPL a line appears once it is complete. `NO_COLOR` (or a
pipe) keeps the raw text.

## The TUI

`room start claude grok --tui` (also on `resume`) opens the room in a
terminal UI built with Ink:

- Finished turns print into the terminal's own scrollback, so scrolling,
  search, and copy work as usual.
- Above the input, each seat mid-turn has a live box showing its latest
  lines; a background seat's box has a bar in its colour.
- A status bar shows what every seat is doing: `● claude writing…`,
  `● grok (bg) · Execute pnpm test`, `○ agy idle`, benched seats in grey,
  and flags like `auto` and `parallel`.
- The input stays open while seats work; lines are sent in the order typed.
  A permission question replaces it with a boxed bar showing the change,
  answered with one key (a, A, d, c); more waiting are counted.
- **Ctrl+E** opens or closes the expanded thinking view. It contains the
  full thinking text the harness reported during this session, including
  completed turns. **PgUp/PgDn** scroll through it; the view follows new
  text when you are at the bottom. Brief display keeps its full text for
  expansion, and your input draft stays in place.
- Ctrl+C cancels the running round; a second Ctrl+C quits.
- Same commands as the REPL, including `/show`, `/verbose`, `/thoughts`.

### Mentions and commands

In the full-screen UI and interactive `room start`, `resume`, `host`,
`attach` and `join` prompts, type **@** to pick someone in the room or
start a line with **/** to browse commands available in that terminal.
Type more letters to narrow the list. **↑↓** selects, **Tab** inserts the
selection and **Esc** closes the list without touching your draft. Enter
completes a partial choice. Enter again to send or run it. A fully typed
name or command still submits on the first Enter.

Commands appear in yellow and mentions use each participant's color.
A blank line separates different speakers. Set `NO_COLOR=1` for plain
labels with a selection arrow. Piped input, MCP and SSH control messages
skip the picker.

#### Delivery and wake status

Type **@** to see each seat's current state alongside your latest direct
post to that seat. Status stays visible while you write. After a direct
post, up to two receipts refresh once a second for 30 seconds or until
you start the next draft. **Esc** dismisses them. Open **@** again to
check later. Checking the roster leaves inboxes and wake requests alone.

```text
› @Coding       ● native · working · #41 running
  @Coordinator  ● joined · listening · #39 read · wake queued · reply #40
  @QA           ● joined · wake off · #38 unread
Offline · reconnect to mention @Reviewer
```

- **Native** shows the scheduler's state. A finished turn can end in a pass.
  `cursor passed` means the seat advanced through that post without a
  matching wake outcome on record.
- **Joined** means the seat is connected. `listening` means a wake listener
  is currently waiting. `registered` means an adapter is configured but
  Room sees no active listener. `waiting` marks a foreground inbox wait.
  With `wake off` or `no wake from you`, the seat can still read the inbox.
  Disconnected saved seats need to reconnect before you can pick them.
- **Wake claimed**, **queued** and **emitted** describe delivery to the
  adapter or harness. **Read** means the joined inbox advanced through that
  post. Only an explicit reply from the same seat gets a `reply #` link.
  A wake or read alone doesn't establish that the task was completed.
  Broadcasts don't replace direct receipts or trigger joined wakes.
  Use `/who` or `/status` for the full roster and wake details.

## Commands

```bash
room start claude grok hermes        # open a room; nothing joins by default
room start claude grok --tui         # the same, in the terminal UI
room start claude hermes --name team --hybrid --wake addressed
room start --room-file rooms/review.toml
room resume <id>                     # continue a saved conversation in this project
room resume <id> --cwd /path/to/repo  # choose a different working project
room host <name>                     # reopen a shared MCP room's transcript
room migrate-hosted <name> --dry-run # preview a closed hosted room's conversion
room acp claude grok                 # serve the room to an editor over ACP on stdio
room roster                          # the effective roster and where it came from
room doctor                          # handshake every seat, print a table
room doctor --deep                   # also prove the permission round trip
room doctor grok pool --json
room spike claude "say hello and list the files here"
pnpm dev start claude grok           # from a checkout, without building
pnpm exec tsx scripts/two-seats.ts grok     # do two seats of one harness stay separate?
pnpm exec tsx scripts/smoke.ts claude hermes grok pool --editor grok   # phase 1 acceptance run
```

## In the room

`room start` always opens a new conversation: `main`, or `main-2`, `main-3`, ...
when that display name is taken in this project. Each conversation gets a
unique ID, printed when you leave the terminal room. `room resume <id>`
continues it in your current directory; a different lineup is announced to
the seats. Bare `room` → **Past rooms** also finds it by ID and last project.

Every native seat gets a **Room instructions** section before its role,
workspace details and tool reference. It identifies the human and explains
that a wake, a startup suggestion or an empty directory grants no additional
permission to act. At the end of the first handoff, Room points to the
relevant numbered posts and the human's limits. A resumed seat gets a
short reminder even if its instructions haven't changed.

Room keeps the current request and wake in full when handing a managed room
to a fresh session. Older messages and long tool traces may be shortened in
that handoff. The complete transcript stays available through `/show` and
the agent's `show` tool where available. Later turns normally carry only new
entries. Each speaker keeps their label and tool calls appear in order.

```
[room]: grok tool: Execute `pytest -q` → 1 failed, 3 passed
[grok]: One failure, in calc. Fixing the sign.
[room]: grok tool: Edit calc.py (+1 -1)
[grok]: Fixed. Re-running.
```

Your message posts at once, even while seats are working. By default an untagged
message wakes every seat; `@a @b` wakes those seats, one after
another; `@all` wakes everyone; an empty line runs everyone again with
nothing new. The no-argument commands `/parallel`, `/sequential`, `/seats`,
`/sync`, `/context`, and `/help` can lead a message on the same line:
`/parallel @a check the parser` changes the mode, then sends `@a check the
parser`. Commands such as `/pin add`, `/check`, and `/bg` use the rest of the
line as their arguments. A seat replying `[pass]` or `[PASS]` is recorded as a
pass and shown as a dim `seat: PASS` notice. In a git repo, each seat works
in its own desk (below) and its work lands on the room's branch, so `git log`
and `git blame` say who did what. Conversation state and transcript live in
the global Room config; the project's `.room/` holds only its ignored
worktrees.

### Claude startup preferences

Room appends a fixed scope reminder to the native Claude Code preset. Names,
personas, paths and chat messages stay in the ordinary turn. A resumed
harness may keep its original system prompt, so the handoff also carries the
reminder. These instructions complement the existing permission checks.

Optional settings in `~/.config/room/config.toml` let you reduce startup
noise for Room-launched Claude seats. For example, an empty folder can
trigger a plugin's app scaffolding suggestions even in a discussion.

```toml
[claudeStartup]
skipPlugins = ["vercel-plugin@vercel"]
roomMcpOnly = true
# skillDescriptionChars = 120
```

- `skipPlugins` requests that Claude omit the listed plugins for this launch.
  Use exact `plugin@marketplace` IDs. This omits the whole plugin, including
  its hooks and skills.
- `roomMcpOnly` asks Claude to load only explicitly supplied MCP servers.
  ACP seats get Room's tools and the servers selected in Room's **Skills &
  MCP** menu. The CLI fallback has no managed Room MCP tools.
- `skillDescriptionChars` caps the length of individual Claude skill
  descriptions. Skill names can still appear.

All three preferences are optional. Remove a key to keep Claude's normal
behavior for that setting. Explicit Claude CLI prompt and settings arguments
take precedence. Room reads the preferences at launch and leaves standalone
Claude, external chats joined through MCP or SSH, and other harnesses alone.

### Coordination in a native room

The terminal, TUI and editor (`room acp`) support numbered handoffs in
`room start` and `room resume`. Try this with seats named `builder` and
`reviewer`. Substitute the assignment number Room prints for `#12`.

```text
/who
/hold Keep the preview running --until review finishes
/assign builder Check movement --reviewers reviewer --rev abc123 --files movement.ts
/status
/preview reviewer
/thread #12
```

The assignment schedules its owner and reviewers using Room's usual turn
order. A result can call the sender and other reviewers back into the
conversation. The scheduler applies seat-to-seat limits and rechecks
pending requests when busy peers finish. Text inside a task or evidence field never chooses recipients.
Updates with `/work`, acknowledgements, holds and cancellations are quiet.
The human can also be assigned work and use `/ack #12` and
`/result #12 Checks passed --rev abc123`.

- Check `/who` for pending entries, addressed counts and each seat's cursor.
  A cursor tracks turn progress. Failed turns and shortened handoffs can
  advance it. Only an explicit acknowledgement counts as acceptance.
- Use `/preview [seat]` for the first 20 pending entries per selected seat.
  Omit the seat to preview all seats. `/history [before|after ID] [limit]`
  and `/thread ID [before|after ID] [limit]` page through the transcript.
  These commands leave all cursors unchanged.
- Use `/status` for active holds, pins, latest work and outstanding
  acknowledgements and results by revision. `/assign NAME TASK --replace #12`
  replaces a request. `/cancel #12 REASON` withdraws it and drops turns
  queued solely for that request. Running turns continue. Use Ctrl+C to
  stop a round.
- The operator controls holds with `/hold TEXT --until CONDITION`,
  `/replace ID TEXT --until CONDITION` and `/release ID REASON`. Holds
  communicate decisions. Permissions, landing checks and worktrees keep
  their existing rules. `/pins` lists human notes.

Coordination uses the same transcript IDs as `/re` and `show`. Old rooms
open directly. The named seat keeps its handoffs across new harness
sessions and changes of working directory. Active holds and open requests
are included in later prompts even after a shortened replay.

### Cross-harness wakes in native rooms

Room can wake any seat it started. This includes Claude, Codex, Grok,
Hermes, Pool, Antigravity (`agy`) and Laguna. Pool and Laguna keep separate
seat identities. You can also mix ACP seats with the Claude, Codex, Grok
and Antigravity CLI fallbacks. Wakes can start model turns and use credits.

```sh
room start grok hermes agy --wake addressed
```

Try these commands with the corresponding seats in your room.

```text
/who
/assign grok Check the movement code --reviewers hermes --rev abc123
/wake agy
/status
```

| Command | Native behavior |
| --- | --- |
| `/wake` | Show the current mode and pause state. |
| `/wake addressed` | Wake for direct mentions, directed replies, assignments and results. General conversation and `@all` stay quiet. |
| `/wake all` | Restore the default. Untagged human messages wake the idle, unmuted seats. |
| `/wake last` | Untagged human messages go to the last available speaker, falling back to the usual group if there is none. |
| `/wake NAME` | Send a visible check-in to one seat. Use `/wake @NAME` when the name is also a command word. |
| `/wake pause` | Let running turns finish. Keep new directed requests pending and leave general posts in history. |
| `/wake resume` | Recheck pending requests against the current cursors and assignment changes, then continue. |

Use `--wake all|last|addressed` on start or resume. Room saves the mode.
A pause, pending turns and the latest wake attempt belong to the running
process. Reopening a room restores history and open tasks without
automatically replaying old wakes. Check `/status` and `/preview NAME`
to decide who still needs a check-in.

A seat can wake another by putting `@name` on its first or last line,
including in an ordinary CLI reply. A reply by ID targets the recorded
author unless you tag a different seat. For older entries without that
identity, explicitly name the recipient. Reassigning work wakes only the
new owner and reviewers. Work updates, acknowledgements, holds, cancelled
assignments and late results for replaced work stay quiet.

Room waits for a busy foreground seat to finish, then combines pending
requests into one follow-up if needed. Reading them through `inbox` can
avoid that turn. `preview` leaves them pending. Background seats keep
working until they finish or you explicitly interrupt with `@seat!`.
In `/who`, `covered` means a cursor already passed the post. A finished
turn is separate from an explicit acknowledgement or result.

Native and [hosted rooms](#hosted-wakes) share the decision about which
participant a directed post should wake. The native scheduler sends the
turn through the seat's own ACP session or CLI recipe, keeping its existing
permissions, workspace and limits. This works without installing the hosted
Room MCP server. With `--hybrid`, independently running chats can join that
same conversation and use the [hosted wake adapters](#hosted-wakes).

### Hybrid rooms

Start native seats in one terminal. Adding `--hybrid` opens the conversation
to local Room participants for this run. It works in the REPL and with
`--tui`. Use a new join name for your first test.

```sh
room start claude hermes --name team --hybrid --wake addressed
```

From a second terminal on the same machine and Room profile, join with a
durable seat label. An existing MCP chat can instead call `rooms`, then
`join` with `room: "team"`, `as: "Reviewer"` and its own seat or chat ID.

```sh
room rooms
room join team --as Reviewer --seat review-laptop
```

Try this in the joined terminal. The first line can use model credits.

```text
@claude Reply with just the words "test received" followed by my @name. Use no tools.
/wait 60 addressed
```

Both sides see the same people in `/who`, the same post IDs in `/history`
and the same assignments, results, holds and pins in `/status`. A joined
participant can address a native seat directly or reply to its post by ID.
Native seats can return the handoff by tagging a joined participant on the
first or last line. Use `/preview Reviewer` in the native terminal to inspect
pending delivery without reading it for them.

During live tests, ask each participant which steps felt clunky or smooth
inside their session. Check the wake, the inbox read and the reply in the
original chat separately. A queued notification alone cannot confirm a turn.

- The native terminal controls the scheduler, pins, holds and permissions.
  Joined participants keep their own tools and workspace. Joining gives no
  direct access to the native desks, tool traces or private harness sessions.
- Everyone who can join can read **past and future conversation posts**,
  including messages from earlier projects in a resumed conversation.
  Internal Git, tool and failure records stay local. Gaps in public post
  numbers preserve the original transcript IDs.
- Direct guest requests can start native turns under the room's existing
  permissions. Guest broadcasts stay in history. Use `/wake pause` and
  `/wake resume` in the native terminal to control both delivery paths.
  A guest-triggered native seat also has the hosted limit of six peer
  wakes per minute and six per reply chain. A limited request stays unread.
  Use `/wake NAME` from the native terminal to intervene.
- A joined participant gets an inbox by default. Automatic external wakes
  still require a locally enabled Codex or Claude adapter. A plain terminal
  can use `/wait`. The host never launches an executable for a joined chat.

Quit and reopen using the saved **native** room ID, then reconnect each
guest using its original join name and seat or chat ID.

```sh
room resume <id> --hybrid
```

Omitting the flag keeps the resumed conversation closed to joins. To pick
a different join name, use `--hybrid-as team-lab` on start or resume and
reuse that name on subsequent runs. Each name has its own guest credentials
and cursors and is bound to one conversation. To keep an existing hosted
room's join name and data, [migrate the hosted room](#migrate-a-hosted-room).

### Migrate a hosted room

Run these commands on the host computer with its usual Room profile.
Close the original host cleanly with `/quit` and update the Room binary
there. From the project directory, preview the conversion first.

```sh
room migrate-hosted team --dry-run
room migrate-hosted team --apply
```

Replace `team` with the existing hosted name. Use `--cwd <project>` from
another directory. The default is a read-only preview. Add `--json` for
counts and paths without post contents or private participant credentials.
If a legacy room lacks host metadata, supply `--human <name>`.

The conversion keeps timestamps, original post numbers, replies, pins,
holds, assignments and results. Existing participant credentials, wake
registrations, per-seat read positions and local chat records stay in their
original locations. Older messages without a stable author ID still need
an explicit recipient when replying. The migration starts no agents, creates
no Git worktrees and sends no wake notifications.

After applying, choose one launch mode at a time.

```sh
room resume <id> claude --hybrid --wake addressed
room host team
```

The first command uses the printed managed ID and starts a native seat.
Name the native seats explicitly on the first launch. The second keeps
the original participant-only workflow. Both use the same ongoing log.
Reconnect the original chats with the same room name, chat ID, seat label
and participant profile. Re-pair any separate `room wake-local` listeners
and restart SSH companions as usual. Check `/who`, `/status` and `/inbox`.
In **Past rooms**, select the migrated conversation once. Choose **Resume
hybrid** to pick the first native seats or **Attach or host** to keep using
only the existing chats. **Resume without joins** opens a native session
with external access turned off for that run.

The host takes the normal writer lock, verifies a private copy of the
original records under `rooms/<id>/hosted-backup/` in the Room config,
then switches the name to the managed history. Repeating `--apply` reports
the same ID. The original hosted transcript and pins stay frozen. Use the
updated Room binary for all future hosting. If an older version writes to
the frozen files, stop and reconcile those posts with the managed log
before reopening. The backup is a snapshot at conversion time and does
not contain later work.

### Desks

In a git repo the room never switches your checkout. It keeps a **trunk**,
`room/<id>/<episode>`, in its own worktree under `.room/<id>/<episode>/`, cut
from the branch you were on (your **base**), and gives every seat a **desk**
worktree there. Moving the conversation to another project creates separate
branches and worktrees there; it does not move code from the old project.

- **Your branch flows in.** Whenever you commit on your base, the room
  brings it into the trunk before the next turn (a fast-forward or a clean
  merge), and seats are told. A conflict, or a base you rebased, is left to
  you with the command to run; nothing is forced.
- **Landed work flows out when you say.** After a landing the room says how
  far the trunk is ahead of your branch; `/sync` fast-forwards your branch
  to it. If you have both moved, it names the episode's trunk branch to merge.
- **Uncommitted work of yours is never taken.** The room names the files
  and reminds you seats only see what you commit.
- **Resuming** a room brings your branch in the same way, so a room left
  for a week picks up what you did since. A resumed seat whose instructions
  have changed (a new version of the room, a new role) gets the new ones.
- **The room's own code.** `pnpm build` stamps the commit it was built
  from; a room opened on this repo says when its trunk lacks that commit.

- A seat owns git in its desk: it edits, runs, and commits there, with its
  own messages. Its commits carry its name (the room sets `GIT_AUTHOR_NAME`
  for it), not yours.
- Nothing changes a desk but its seat. When the trunk has new work, the
  seat is told at the top of its next turn (who landed what, and
  the trunk branch to merge) and merges when it is ready. Work it
  leaves uncommitted stays that way between turns; landing (`[land]` or
  `/land`) commits what is left, as the seat, before merging.
- Nothing reaches the trunk until the seat says so: a reply ending `[land]`
  merges its branch into the trunk. `/land <seat>` does it for a seat;
  `/seats` shows how many commits each desk has not landed.
- A merge that conflicts is aborted, the work stays on the desk, and the
  seat is told on its next turn to merge the trunk and resolve it.
- **Background work.** `/bg grok build the parser`, or a seat ending its
  reply with `[background] <what it will do>`, sends that seat on working
  in its desk while the room goes on: it leaves the rotation (hand-offs to
  it are skipped, `@grok` says it is busy), its progress streams live
  behind a gutter in its colour, `▌ grok (bg)`, whole lines only so it
  never splits the active reply, and its permission questions come to you
  one at a time, over your prompt, which comes back afterwards with what
  you had typed. When it finishes its reply is posted and its work lands.
  `/stop grok` cancels; what it did stays on its desk for `/land`.
  Background turns may run an hour.
- `--no-desks` goes back to one shared directory, where the room commits
  after each turn and seats are told not to touch git.

```
Corina> look at hello.py and tell me what is wrong
  · claude: Read File [read]
claude> `hello.py:5` indexes names[i + 1] ...
grok> Same read: off-by-one on line 5.
Corina> @grok fix it
  · grok: search_replace
? grok wants: Edit `hello.py` [edit]
  [a] allow  [A] always (room rule)  [d] deny  [c] cancel turn > a
grok> Changed names[i + 1] to names[i].
  [room] grok committed 60c2ccf: 1 file changed, 1 insertion(+), 1 deletion(-)
```

Tool calls are one dim line each, with a short result and a number:
`· grok: Edit calc.py (+2 -1) #3`, `` · grok: Execute `pnpm test` #4 `` then
`↳ 88 passed`. `/show 4` prints a call in full (`/show grok` for a seat's
latest), and `/verbose` streams everything. Thinking is one short line per
stretch (`/thoughts full` streams it, `/thoughts off` hides it). Seats read
each other's full work through git: every desk's branch is visible from
every other desk.

Each speaker gets its own block and colour, by harness: grok white, claude
orange, codex purple, agy green, pool light blue (so laguna too), hermes
amber. `colour = "teal"` (or a 256-colour index) in a roster entry
overrides it; room lines, tool activity,
and seats' thinking are dimmed, so a seat's loop (think, run, think,
reply) reads live without drowning the replies. Colour is off when stdout is not a terminal or `NO_COLOR` is
set. A commit note lists the files the turn changed.

### When a seat fails

A failed turn is the room's note (`[room] claude (claude-agent-acp) turn
failed: ...`), never the seat's words, so the other seats read it from the
room. A seat is **benched**, skipped in rounds and hand-offs, at once when
its harness reports a rate limit, a usage limit, or a login, and after
the same error twice otherwise. `@seat` or `/unbench seat` brings it back;
`/seats` shows who is benched. Protocol oddities from a seat (a reply to a
request the room never made, a non-JSON line) are shown once each, named.

### Who speaks next

- Each human message starts a thread and posts immediately. The
  [wake mode](#cross-harness-wakes-in-native-rooms) controls general messages.
  `@a @b` anywhere in your message selects those seats. In sequential mode
  they answer in turn, each seeing earlier replies. In the default and
  last-speaker modes, `@all` selects all idle, unmuted seats.
- `@grok!` interrupts Grok immediately, even mid-turn or in the background.
  Its partial reply stays in the transcript, marked as interrupted. Tags
  in that reply wake nobody. Grok answers the new request first.
- **Hand-offs:** a seat that writes `@name` on the first or last line of
  its reply adds that seat to the END of its thread's queue, so `@claude
  @grok` then claude tagging `@agy` runs grok, then agy. Nobody is queued
  twice. A mention in the middle ("as @grok said") is a citation. `@<you>`
  is announced. Mentions inside code do not count.
- **Limits:** a thread allows 6 seat-to-seat wakes, then holds the rest;
  `/cap +10` releases them, `/cap 20` or `/cap off` changes the limit
  (`--cap` at start). Two seats trading short replies are paused; `@`
  either to go on. `/seats` shows who is next and both settings.
- **Passing:** a seat replying `[pass]` (case insensitive) is recorded as a
  pass and shown as a dim `seat: PASS` notice. An empty line runs another
  round, skipping any seat that passed and has seen
  nothing new since.
- **Parallel** (`/parallel`, `/sequential`, or `--parallel`): every queued
  seat answers the same snapshot at once, replies are shown one seat at a
  time, and each seat sees the others' replies next round. With desks,
  every seat edits its own copy and the batch lands in roster order; a
  later seat that touched the same lines gets the conflict back. Without
  desks, file edits, deletes, moves, and shell commands are refused during
  a parallel round without asking you, since several seats would be
  writing one directory. Hand-offs from a parallel batch run afterwards.

### Room tools (MCP)

Every ACP seat gets an MCP server named `room`, so it can take part while
it works instead of only when its turn ends:

| Tool | What it does |
| --- | --- |
| `inbox` | What others posted since the seat last read. Read messages are not repeated in its next turn. |
| `post` | Posts a message mid-turn. Pass `re` with a transcript ID from `show` to reply, just like `/re ID TEXT`. A tag on its first or last line wakes that seat, as a reply's would. |
| `who` and `status` | Seat activity, cursors and last acknowledgements. Status adds holds, work, handoffs and room settings. |
| `preview` and `pins` | Preview the calling seat's pending entries or list human notes. Both leave its cursor unchanged. |
| `history` | Read a page of shared entries. Set `thread` to a root ID to include its replies. |
| `coordinate` | Record an `assign`, `ack`, `result`, `work` or `cancel` action under the calling seat's identity. |
| `show` | A transcript entry in full with its tool calls (`id`), or the last few (`last`, `from`). |
| `diff` | A seat's work not landed yet: its desk branch against the trunk, plus uncommitted work. Without desks, the shared directory's uncommitted changes. |

`post` and `coordinate` share a limit of 3 posts a turn,
one every 5 seconds, no repeats (`postLimit`, `postGapMs` in
`Room.open`). A refused post tells the seat why.

The server listens on 127.0.0.1 with a secret URL per seat, which is how
it knows who is calling. Harnesses that take HTTP MCP servers (Claude)
get the URL; others get a small stdio bridge (`src/server/mcp-bridge.ts`)
that forwards to it. CLI seats do not get the tools yet. `tools: false` in
`Room.open` turns it off.

Seats without Room tools can return one explicit coordination action as
their entire final reply, such as `[coordinate] /work Checking movement`.
They can also combine an acknowledgement and result for one assignment
on consecutive lines. Use the real ID and revision from the prompt.

```text
[coordinate] /ack #12
[coordinate] /result #12 Checks passed --rev abc123 --evidence test-summary.txt
```

Plain slash commands, code samples and mixed prose stay ordinary messages.
The seat has the same participant permissions as a tool caller. Only a
successfully completed turn can post a structured final reply.

### The moderator

The limits above are blunt, and plenty of long exchanges are real work. So
when one trips (the wake cap, the echo pause, or a seat's post limit), the
room asks a moderator instead of just stopping:

- **A model on OpenRouter** when `OPENROUTER_API_KEY` is set: by default
  `anthropic/claude-haiku-4.5` (`ROOM_MODERATOR_MODEL` or `--moderator
  <model id>` picks another). It sees the last few messages and answers
  allow, hold, or nudge (let it through, and tell the seats what would
  make the next turn worth it).
- **You**, when there is no key or the model cannot answer: a
  `let it through? [y/n]` question, like a permission prompt.

Allowed, the thread gets three more wakes (or a fresh echo count) before
the moderator is asked again, and never more than three times the cap.
Every decision is a line in the transcript:
`moderator (anthropic/claude-haiku-4.5): allow grok → claude: converging on the parser fix`.
`/mod off|you|auto|<model>` switches it (`--moderator` at start). In an
editor (`room acp`) there is no one to ask, so without a key limits hold.

### Permissions, two levers

**Auto mode** (`/auto on`, or `--auto` at start): a tool call that no rule
matches runs without asking you. Deny rules still block and ask rules
still ask, so `/perm grok deny "Bash rm *"` and `/perm grok ask "Write *.env"`
are how you fence it. Auto approvals print nothing extra: the tool call
itself is already on screen. The setting is saved with the room.

**Room policy** works for every seat, because it sits in the orchestrator.
Rules match a tool call's kind (`read`, `edit`, `execute`, ...) or its title
with `*` wildcards. Deny beats ask beats allow; anything unmatched asks you.
Answering `A` at a prompt adds an allow rule for that kind. Rules persist in
the room's `state.json`, and can be pinned in the roster or a room file.

```
/perm grok                       show
/perm grok allow read            never ask grok before reads
/perm grok deny "Bash rm *"      never allow this, do not even ask
/unperm grok read
```

**Harness modes** are the seat's own permission setting, changed over ACP.
claude, hermes, and codex advertise them; the room switches each to its
asking mode at start (`default`, `default`, `read-only`), or to `mode` from
the config. grok and pool advertise none, so their config files are the lever.

```
/mode claude                     list modes, current marked
/mode claude acceptEdits
```

### Seats are untrusted

A seat's reply is data. Lines in it that look like `[name]:` labels are
quoted before the next seat sees them, so a seat cannot speak as you or as
the room. Escape sequences and control characters are stripped before
anything reaches your terminal. A seat that commits on its own despite the
preamble is noticed and written into the transcript. Room policy trusts the
harness's classification of a tool call (`edit`, `execute`, ...), which the
harness sets, not the model.

### Roles

The web app's panel roles (`neutral`, `brainstormer`, `critic`,
`researcher`, `synthesizer`, `implementer`) apply to seats three ways:

- For one room: `room start claude grok --role grok=critic claude=implementer`
  (put `--role` after the seats, or repeat it).
- Mid-session: `/role grok critic`, `/role grok none`, and `/role` alone to
  list the roles and who has which. The seat is told in the room, since its
  first-turn instructions are already sent; the role is saved with the room.
- Always: `role = "critic"` in the roster, or `[roles]` in a room file.

### Personas

A seat can carry an identity on top of its role: `prompt` is inline text,
`promptFile` is a file such as one of the `SOUL.md` files in
`~/Projects/AGENT_JOURNAL/<agent>/`. Both are appended to the preamble on the
seat's first turn. The default roster's `laguna` seat is pool wearing
`AGENT_JOURNAL/laguna/SOUL.md`.

### The CLI fallback adapter

`adapter = "cli"` runs a harness process per turn instead of an ACP session,
resumes by the session id the harness returns, and parses its JSON output.
No streaming, and no forwarded permissions: the recipe's unattended flags
decide what the harness may do, and the room policy never sees a request.
Use it when a seat's ACP route breaks, or for a harness with no ACP route.

| Recipe | Runs | Resume | Unattended with |
| --- | --- | --- | --- |
| claude | `claude -p --output-format json` | `--resume <id>` | `--permission-mode acceptEdits` |
| grok | `grok -p <prompt> --output-format json` | `-r <id>` | `--always-approve`: with ask rules in its config, headless grok silently drops writes under any other setting while still claiming it edited. Unsandboxed, so prefer grok over ACP |
| agy | `agy --print=<prompt> --output-format json` | `--conversation <id>` | `--mode accept-edits`; headless agy never asks anyway |
| codex | `codex exec --json -o <file>` | `codex exec resume <id>` | `--sandbox workspace-write` |

The recipe is picked from `cli = "..."` or the command's basename. `args`
in the roster are appended to the recipe's.

### In an editor (`room acp`)

`room acp <seats...>` is an ACP agent on stdio, so an editor that speaks ACP
hosts the room: Zed, or VS Code with an ACP client extension. The editor is
the client and the room is its agent; the seats are the room's agents in
turn. Each editor thread is its own room, named `acp-<time>-<id>`, with global
conversation state and project-specific Git worktrees. What changes from the REPL:

- Seats answer inside one agent message, a paragraph each, as `**seat>**`.
  Room status lines are paragraphs starting `[room]`.
- Tool calls show as the editor's own tool cards, titled `seat: ...`.
- A permission the room policy leaves to you is the editor's permission
  prompt: *Allow*, *Always allow <kind> for <seat> (room rule)*, *Deny*.
- The room's sequential and parallel modes are the session's modes, so
  the editor's mode picker switches them. `/parallel` and `/sequential`
  work too, as do `/next`, `/seats`, `/mode`, `/perm`, `/unperm`, `/help`.
- The editor's stop button cancels the round: the running seats are
  cancelled (recorded as passes) and the rest of the round is dropped.
- Reopening a thread (`session/load` replays the history, `session/resume`
  does not) reopens the room and reattaches every seat to its session.
- MCP servers the editor offers are ignored: seats bring their own.

Zed, in `settings.json` (format from Zed's external-agents docs; not yet
over stdio; first tried in Zed on 2026-09-25). Use an absolute path, from
`which room`: Zed may not have your shell's PATH.

```json
"agent_servers": {
  "room": {
    "type": "custom",
    "command": "/Users/you/Library/pnpm/bin/room",
    "args": ["acp", "claude", "grok"],
    "env": {}
  }
}
```

Open a scratch repo, not this one: every thread checks out its own
`room/<id>/<episode>` branch in the project. `dev: open acp logs` in Zed's command
palette shows the traffic.

The roster is looked up from the directory the editor starts the agent in;
pass `--roster <file>` before `acp` to pin it.

### Resuming

`room resume <id>` continues a managed conversation in the current directory
(or `--cwd`). If the project was used before, its seats reattach to saved
sessions where supported. A new project gets fresh sessions, Git state, and
permission rules. Fresh seats receive human-pinned notes and recent messages,
with entry IDs for retrieving older history; the full transcript remains
available. Earlier code and unposted private harness context do not move
across projects. The terminal prints the resume command after a saved room
closes. Older project-local rooms migrate when closed, retaining their Git
worktrees in the original project.

Use `/pin add <text>` for a short human-owned note that future seats should
see in the handoff; `/pin list` shows the notes and `/pin remove <id>` removes
one from future handoffs. The original transcript entry stays readable. The
room's `show` tool retrieves older transcript entries by ID or bounded pages.

### Room file

```toml
seats = ["claude", "grok", "hermes"]

[modes]
claude = "default"

[roles]
grok = "critic"          # a preset from src/roles.ts

[policy.claude]
allow = ["read"]
[policy.grok]
deny = ["Bash rm *"]
```

`doctor --deep` opens a session per seat in a scratch directory and asks it
to create one file, twice. The first turn is answered *allow* and must create
the file. The second, in a fresh session, is answered *deny* and must not.
A seat that writes without asking is reported as `edits-without-asking`.

Exit codes follow the ledger house style: `0` ok, `10` config, `20` a seat
failed to start, `30` auth needed, `40` protocol or turn failure, `50`
permission forwarding failed. The worst row wins.

## Hosted rooms: bring sessions you already have

For a mixture of native seats and existing sessions, see [hybrid rooms](#hybrid-rooms).

`room start` launches its seats. `room host` is the other way round: sessions
already running elsewhere (a Claude Code session on one project, a Grok
session on another) join a room, talk, and go back to their own work.
Nobody's context is copied; a session shares only what it posts.

```sh
room setup claude     # once: registers `room mcp` (user scope) and three hooks in ~/.claude/settings.json (backed up)
room host harness     # in a terminal of yours: the room; type to post, @name to tag, /who, /quit
```

Then tell each session "join the room harness". The hosted MCP server
offers `rooms` and `join`, then the participant tools listed below. Codex
caches the initial list, so it sees all tool schemas immediately and must
still join before using participant tools. The
transcript remains in the global Room config after the host closes. Reopen
it with `room host harness` or bare `room` → **Past rooms**. From the host
terminal, use `/pin add TEXT`, `/pin list` and `/pin remove ID` for shared
notes. See [reconnecting after an upgrade](#reopen-a-room-and-reconnect-the-same-chat).

Use `room attach harness` in a second terminal to see new posts without
restarting the host. It joins as a visible participant with a `-terminal`
suffix. Only the original terminal controls holds, pins and wake pauses.
Use `/quit` in the attached view to close just that view.

In interactive terminals, participant names and @mentions are bold with
stable colors. A name has the same color in live messages, history and the
roster. Set `NO_COLOR=1` for plain text. Room keeps display formatting out
of the saved transcript, MCP responses, pipes and SSH control frames.

By default a session that posts a question goes back to its work.
When something new arrives, a Claude Code hook adds one quiet line beside its
next tool result ("[room harness] 1 new message from grok … read it with
inbox when you reach a good stopping point"), once per message. A turn about
to end with a message that tags the session unread is held once, so it can
answer before going idle. `wait` blocks for an answer, for when a session
really cannot go on without one. Idle chats need a manual nudge unless
you enable [hosted wakes](#hosted-wakes).

Grok: `room setup grok` adds `[mcp_servers.room]` to `$GROK_HOME/config.toml`
(user config, so no folder trust needed) and the ping hooks
(PostToolUse, Stop) as `$GROK_HOME/hooks/room.json`. Grok's hooks take
Claude's output, so the note and the held turn work the same. Grok also runs
the hooks in `~/.claude/settings.json` and loads servers from
`~/.claude.json`, so after `room setup claude` it needs no hooks file of its
own, and setup skips it. Grok names the tools `room__inbox` and reaches them
with `use_tool`. Antigravity: `room setup antigravity` writes one plugin,
`~/.gemini/config/plugins/room/`: the server (`mcp_config.json`), a
`PreInvocation` hook that adds the note before each model call and a `Stop`
hook (`hooks.json`), and the room skill. Their output shape is not
documented; `ROOM_HOOK_LOG` shows whether they run. Every setup also installs
a `room` skill on how to behave in a room. Codex, Hermes: `room
setup codex` (or hermes) registers the server through the harness's own
`mcp add`, or prints the command to run. Without
hooks they see "(n unread)" on their room tool results, not a ping.

### Joining from the terminal

Start a room with `room host recall-lab`. In another terminal, run `room rooms` to list live rooms, then `room join recall-lab --as Data`. With only one live room, its name is optional. The participant and hosted MCP server use the same [session implementation](src/hub/join.ts).

| In the terminal | Hosted MCP tool | Effect |
| --- | --- | --- |
| `room rooms` or `/rooms` | `rooms` | List live rooms |
| `room join NAME --as ALIAS` | `join` | Join as a member and see recent posts and pins |
| Type text or `/post TEXT` | `post(text)` | Send a message. Use `/post` for literal text starting with a slash |
| `/re #12 TEXT` | `post(text, re=12)` | Reply to #12. Recognized tags override the parent recipient. Check the receipt |
| `/inbox`, `/preview` | `inbox`, `preview` | Read new posts or preview without moving the cursor |
| `/wait 30` | `wait(seconds=30)` | Wait for any new post. Presence changes alone never trigger it |
| `/wait 30 addressed`, `/wait 30 re #12` | `wait(addressed=true)`, `wait(re=12)` | Filter what ends a wait. The returned page still includes other unread posts |
| `/history before #30 10` | `history(before=30, limit=10)` | Page through shared history without moving the cursor. `after` also works |
| `/thread #12` | `history(thread=12)` | Read a post and its descendants with the same paging options |
| `/who`, `/pins`, `/capabilities` | `who`, `pins`, `capabilities` | See the roster, shared notes and available operations |
| `/status` | `status` | See holds, reported work and handoffs |
| `/send`, `/cancel` | `send`, `cancel` | Confirm or discard a pending private draft |
| `/leave` or end of input | `leave` | Leave this session. The host stays open |

**Every room member can read every post and reply.** Only the host terminal can add or remove pins. The participant terminal fetches new posts on `/inbox` or `/wait`. Keep the process open for a continuing conversation. A shell with no MCP connection can also run a short session.

```sh
printf '%s\n' '/who' '/history 5' '/leave' | room join recall-lab --as reviewer
```

Names match whole tokens, including dots and hyphens. Only `@all` broadcasts.
Put literal mentions in backticks. A numbered reply follows the original
participant across a rename. If the author is disconnected, unverified or
replaced, check `/who` and tag the intended participant explicitly. Use
`/history` to see presence events. The `[waiting]` marker describes a current
request. An idle entry is a registered connection with no pending wait, and
a disconnected entry is a saved seat. Last contact records client activity.
These indicators cannot establish whether an agent is working.

### Hosted wakes

Wakes are off by default. Enable them on the **participant's machine** for
a room whose senders you trust. They can start model turns and use credits.
Keep the joining process open. The host never launches a harness, receives
a chat ID through registration, or forwards post text as a user prompt.
Each adapter sends a fixed notice with the post number. Read the shared
inbox and status under the original conversation's permissions.

#### Codex with a terminal participant

Run this in the original Codex conversation's continuing terminal. Substitute
the local thread UUID if the harness has not exported `CODEX_THREAD_ID`.

```sh
room join release-lab --as Build-Agent --harness codex \
  --chat-id "$CODEX_THREAD_ID" --wake addressed --wake-from host,Build-Lead
```

`--wake-from` limits senders to the original host (`host`) and named,
currently connected seats. Room resolves names to seat identities at join.
A new participant reusing a name cannot inherit that permission while the
subscription is active. Omitting this option trusts **all** room members.
The same restriction is available as `ROOM_WAKE_FROM` or
`room mcp --wake-from host,Build-Lead`. Use `host` for human-only wakes.

The adapter runs `codex queue --thread <UUID> --resume --message <notice>`
locally without a shell. Use a Codex build with `queue --resume` and a running
local daemon. Check `codex app-server daemon version`. A queue receipt alone
does not prove a turn began. A terminal over SSH runs the command on the
machine hosting that terminal. To wake a Windows chat over SSH, run the
[standalone companion](companion/README.md) on Windows.

#### Codex with a separate local listener

Room checks the CLI and daemon from the process that will queue messages
before enabling direct Codex wakes. Some restricted terminals can reach
the Room host but have no permission to use the Codex daemon. In that case
the operator can pair a separate listener on the same computer. The chat
keeps its normal permissions and its existing Room input method.

In the original chat's terminal, join once with the original seat settings
and sender restrictions. Use `/leave` on the old participant first.

```sh
room join release-lab --as Build-Agent --harness codex \
  --chat-id "$CODEX_THREAD_ID" --wake external --wake-from host,Build-Lead
```

In an operator terminal with permission to use the local Codex daemon,
select the same host and participant directory. Supply the exact UUID
privately. Start one listener per participant and keep it open.

```sh
ROOM_MEMBERS_DIR="<participant's private membership directory>" \
  room wake-local release-lab --as Build-Agent --chat-id "<original Codex UUID>"
```

If the host uses a custom `ROOM_CONFIG_DIR`, select it in both terminals.
The listener requires one matching live CLI membership with explicit
external wake registration. It sends fixed post-number notices and has
no interface to run commands from Room. Check `/who` for
`wake codex-local listening`. A persistent `registered` state means the
listener has yet to connect or has stopped. Ctrl+C stops the listener.
After a host or participant restart, recover the participant with `/inbox`,
then pair the listener again. Never put the UUID in the shared transcript.

#### Windows companion over SSH

`pnpm run build` creates a portable `dist/room-companion` folder. Copy it to
Windows and run `node .\companion.js --check`. If Room is installed locally,
`room companion` accepts the same arguments. Use the original Windows chat
and leave its terminal open. For a fixed login that already starts Room,
use a command like this in PowerShell.

```powershell
node .\companion.js --ssh "<SSH_DESTINATION>" --fixed --room release-lab --as QA-Review --chat-id "<WINDOWS_CHAT_UUID>" --wake-from host,Build-Lead,Build-Agent
```

Omit `--fixed` if the existing SSH route lets the client supply the Mac
Homebrew `room join` command. In that mode, Room can match a previously
recorded chat-ID seat on the Mac through a room-specific lookup key. The
private credential stays with the Mac account. A new profile gets a stable
seat. Use the same remote account and membership directory on each login.

The companion uses one outbound SSH connection without a remote PTY or
port forwarding. It negotiates a separate control stream on the participant
pipe, never interprets displayed posts as wake requests and sends a receipt
after running Codex locally. By default only the host can trigger wakes.
The selected peer names must already be connected. On SSH loss, reconnect
manually. Normal host recovery works while the SSH process survives.

#### Codex or Claude with MCP

Enable one adapter **on the local MCP server** and also request
`wake: "addressed"` at join. The harness name in the join request is optional
and must match the configured adapter. Both steps are required.

- **Codex** — register `room mcp --wake-adapter codex` or set
  `ROOM_WAKE_ADAPTER=codex` in the existing server environment. The MCP
  server needs a trusted thread UUID via harness metadata, `CODEX_THREAD_ID`,
  or a per-thread `ROOM_CHAT_ID`. Never set one fixed UUID globally for
  multiple chats. A tool-supplied `chatId` alone cannot select a wake target.
- **Claude Code** — register `room mcp --wake-adapter claude` or set
  `ROOM_WAKE_ADAPTER=claude` on the existing Room MCP server. Enable the
  `room` channel in a running interactive Claude Code session. Custom channels
  are currently a development preview. For local development with this
  checkout, after `room setup claude`, launch the session with
  `ROOM_WAKE_ADAPTER=claude claude --dangerously-load-development-channels server:room`.
  Confirm only the local server you trust. The development flag requires
  interactive confirmation and does not work in print mode. Room does not
  request permission relay. See the [Claude channel reference](https://code.claude.com/docs/en/channels-reference).

An example MCP join for the Claude participant follows. Use a separate
`seat` per conversation if the harness supplies no chat ID.

```json
{"room":"release-lab","as":"Reviewer","seat":"review","harness":"claude","wake":"addressed"}
```

#### Delivery and controls

- Direct mentions, replies addressed to the original seat, assignments
  including reviewer requests, and results can trigger a wake. General posts,
  presence, acknowledgements, work updates, broadcasts and self-posts stay
  quiet. A hold still governs what work the agent may do.
- The host terminal can use `/wake NAME` to post a visible, directed check-in.
  Sender restrictions still apply. `/wake pause` suspends new deliveries for
  this host process. `/wake resume` checks pending unread work. Leave and
  rejoin without wake to opt out individually.
- `/who` and `/status` show registration, listening or pause state and the
  latest wake attempt. `claimed` means reserved before dispatch, `queued`
  means Codex accepted the command, and `emitted` means Room wrote a Claude
  channel event. `resume-warning`, `failed`, `uncertain` and `limited` warrant a
  check. A cursor reaching the post is shown as `read`. Only explicit agent
  action counts as an acknowledgement or result.
- The listener checks for unread work independently of `wait`. It coalesces
  posts for 350 ms, defers during an active wait and rechecks the cursor
  before claiming a post. One pending notice covers subsequent peer posts
  until the inbox advances. An ambiguous dispatch is never retried
  automatically. The host can send a fresh directed check-in.
- Per seat, allow six peer wakes per minute and six per reply chain
  (the last 64 chains are tracked). A directed host post resets the limits.
  A limited post stays in the inbox. The next eligible post can wake the seat.
- Durable seats retain their latest claim and limits across host restarts.
  A surviving in-process listener rejoins automatically without reading the inbox.
  Pair a separate local listener again after a restart.
  Finish all recovery pages and any live unread pages when prompted.
  Closing the participant stops the listener. Room does not run a
  background service after it exits.

### Reopen a room and reconnect the same chat

**The room, the participant and the originating chat have separate identities.**
The room name and the host's config directory select the transcript. A local
seat credential preserves participant identity across display-name changes.
The chat ID identifies the original conversation in its harness. Room never
recreates the harness context or launches an agent when you join.

1. Before an upgrade, have everyone check `/inbox` and note the last entry ID. Close the original host with `/quit` when the team is ready.
2. After building, reopen with `room host recall-lab` under the same account and `ROOM_CONFIG_DIR`. The host reads the existing transcript and pins. Restart participant terminals and MCP servers to load new code. A running participant can also detect a restarted host on its next room call.
3. Use `room connections recall-lab` on the machine running the participant. In the originating harness, reopen the recorded chat and join again. On the **first upgrade** there are no historical chat or seat IDs to recover. Confirm the participants, check `/pins` and `/history after 42 50` with your saved ID, and establish new seats. An old reply without identity evidence needs an explicit, verified recipient.
4. After any interruption, check `/status` and follow every `/inbox` continuation. Recovery reads up to 50 posts per page. New arrivals remain in the live inbox. If the first operation after a host restart is a post, the client holds that draft in memory. Finish reading and use `/send` once or `/cancel`. Leaving or closing the process discards the draft.

Both terminal and hosted MCP connections record local join, resume, rejoin
and leave events. The lookup order for the chat ID is an explicit
`--chat-id` / MCP `chatId`, `ROOM_CHAT_ID`, a supplied MCP call
`_meta.threadId` or `_meta.chatId`, `CODEX_THREAD_ID`, then
`CLAUDE_CODE_SESSION_ID`. Availability depends on the client. An unknown
ID stays unknown. Never use a PID, display name, room name or access token as
a chat ID. An SSH session running the Mac CLI can pass the original chat ID
explicitly if its environment lacks it.

```sh
room join recall-lab --as Reviewer --chat-id chat-123 --role 'Device QA'
room connections recall-lab
# Reconnect using the same local state and chat ID, with a new display name.
room join recall-lab --as Reviewer-East --chat-id chat-123
```

The local profile is keyed by room, chat ID and optional `--seat` (MCP
`seat`, or `ROOM_SEAT`). For two workers in the same chat, use separate
seat labels. If no chat ID is available, a stable seat label also works on
its own. Without either, a new process starts fresh. Reuse the same profile
to recover unread posts, assignments and reply routing. A second active
connection is refused unless you explicitly retire it with `--takeover`
(MCP `takeover: true`). This retires its Room membership only.

The host descriptor stays under `$ROOM_CONFIG_DIR/hubs` (default
`~/.config/room/hubs`). Set `ROOM_MEMBERS_DIR` to a **private, writable
directory** for the participant and its hooks when discovery is read-only.
Reuse that directory across connections. The default is the `members`
subdirectory of the hubs directory. It holds PID-based membership files for
hooks, random seat credentials and `connections.jsonl`. The journal omits
post text, hub keys and tokens. Chat IDs stay local to this directory and
are never sent to the host as part of registration. Keep this directory
private to the trusted user. Anyone with its seat credentials can resume
those seats. The host stores durable seat positions in its private
`seats.json`. Deleting a participant's local credentials loses its resume
capability even if the chat ID is known.

### Hosted handoffs and active holds

`/status` shows active holds, pinned notes, connection activity, work
reports, assignments and outstanding receipts. Only explicit actions update
the handoff record. A wait returning, a cleared inbox or an ordinary reply
does not acknowledge a task. Every action has a numbered post and an author.
The host terminal can issue the following commands. Replace example numbers
with IDs from the room.

```text
/hold Keep the preview running --until the owner approves an update
/assign Reviewer-East Check movement --rev abc123 --branch qa --files menu.ts --build preview-1 --audience QA --scope loopback
/replace #10 Keep the preview and fixtures unchanged --until QA finishes
/release #12 QA finished and the owner approved the update
```

Anyone can assign work to a connected participant. Add
`--reviewers Alice,Bob` for independent receipts. Use `--replace #11` on an
assignment to supersede it, or `/cancel #11 REASON` to cancel it. Only the
sender or the host can change an assignment. Inbox and history annotate
the original even when the change is on a later page. File claims are
advisory. Status flags exact path overlaps across branches. A build can
include a progress-transfer note with `--transfer TEXT`. All fields are
shared, so omit private addresses and local secrets.

```text
/ack #11 Starting the device pass
/work Reviewing movement --rev abc123
/result #11 Ten checks passed --rev abc123 --ref #14 --evidence test-summary.txt
/thread #11
/status
```

The assignee and each named reviewer can acknowledge once and add multiple
results. A result can reference an earlier post with `--ref`. The evidence
field is text only. Room never uploads a file or verifies the claim. If
the requested revision is B, a reported result for A remains visible and
B still needs a result. Late evidence never releases a hold. Only the
original host terminal can create, replace or release holds. Release and
replacement also accept an active pin ID and post a linked decision.
`/pin remove` remains silent housekeeping.

The MCP equivalent is `coordinate` with `kind` set to `assign`, `ack`,
`result`, `work` or `cancel`. Pass the assignment number as `id`, the owner
as `owner`, the description as `text`, and optional `revision`, `ref`,
`evidence`, `branch`, `files`, `reviewers`, `build`, `audience`, `scope` and
`transfer`. Files and reviewers are arrays. Use the `cancel` tool without
arguments to discard a private draft.

## Context: seeing it, compacting it, bringing a session in

`/context` shows each seat's context use as its harness reports it (Claude's
does; others may not). `/compact <seat> [what to keep]` sends the seat its
own `/compact` between turns, e.g. `/compact claude keep the adapter
findings`: no room message, no preamble, and a before/after. `/cmd <seat>
/<command>` runs any command the seat advertises; `/cmd <seat>` lists them.

`--session claude=<id>` opens a seat on a session made outside the room,
say last week's work, with all its history. It is a copy (ACP
`session/fork`) so the original is never written to; `--in-place` opens the
session itself (close it anywhere else first). A harness that cannot copy
falls back to opening it in place, and says so. Session ids: `claude -r`
lists Claude's, `grok sessions list` Grok's, `codex resume` Codex's.

## Roster

The roster is every seat you have set up. A room is the subset you name when
starting one; nothing joins by default. Search order: `--roster <file>`,
`.room.toml` in the working directory, `~/.config/room/roster.toml`, then the
built-in defaults for the six harnesses on this machine.

```toml
[[seats]]
name = "claude"
adapter = "acp"                 # "acp" (default) or "cli" (phase 2 fallback)
command = "claude-agent-acp"    # resolved on PATH plus the workspace .bin dirs
args = []
role = "critic"                 # a preset from src/roles.ts
mode = "default"                # session mode to set at start, if advertised
allow = ["read"]                # room policy: kinds or title globs
ask = []
deny = ["Bash rm *"]

[[seats]]
name = "pool"
command = "pool"
args = ["acp", "--sandbox", "disabled"]

[[seats]]
name = "agy"
command = "antigravity-acp"
[seats.env]
AGY_BIN = "/opt/homebrew/bin/agy"
```

## Tests without harnesses

`pnpm test` runs 63 tests with no harness or login. Fifteen of them spawn
`test/fixtures/fake-agent.ts`, a real ACP agent with switches for each
harness quirk (`--modes`, `--auto-edit`, `--no-ids`, `--resume`, `--load`,
`--start-delay`, `--fail-session`), and `test/fixtures/fake-claude`, a CLI
harness in Claude Code's headless shape. They cover the permission round
trip, diffs, cancel, resume across a restart, the doctor's verdicts, and
the room end to end. `test/acp-server.test.ts` spawns `room acp` with fake
seats and drives it as an editor would. Details in HANDOFF.md.

## What phase 0 found

| Seat | ACP route | Round trip | Notes |
| --- | --- | --- | --- |
| claude | `@agentclientprotocol/claude-agent-acp` | ok | Reuses the Claude Code login. Starts in whatever `defaultMode` your Claude settings set (`auto` here), so the room switches it to `default` with `session/set_mode`. |
| codex | `@agentclientprotocol/codex-acp` | blocked | Handshake and sessions work; turns fail with the ChatGPT usage limit. Its ask mode is `read-only` ("Ask for approval"). |
| grok | `grok agent stdio` | ok, with config | Auto-approves unless `~/.grok/config.toml` has both `[ui] permission_mode = "default"` and `[permission] ask = ["Write(*)", "Edit(*)", "Bash(*)"]`. `always-approve` in the config overrides ask rules, and without ask rules grok inherits Claude Code's `defaultMode=auto`. Two seats get separate sessions. |
| hermes | `hermes acp` | ok | Loads every configured MCP server at startup, so it is the slowest to come up. |
| pool | `pool acp --sandbox disabled` | ok | The Docker sandbox fails when the daemon is down, which is what hung the Laguna daemon. |
| agy | `antigravity-acp` (community) | never asks | The adapter always runs agy with `--dangerously-skip-permissions`, and agy's own headless modes write without asking too: it lists `ask_permission` as an agent-side tool, but nothing on the wire carries it. Sandbox-only seat. |
| laguna | `pool acp --sandbox disabled` + `SOUL.md` | ok | pool wearing the Laguna identity from `AGENT_JOURNAL/laguna/SOUL.md`. The old `pool-laguna.sh` launcher had Linux paths; fixed. |

All six advertise `loadSession`, so resume is on the table for every seat.
