# Plugin `openapps`

With this plugin, your own Claude Code builds and changes apps on the openapps
platform. The plugin contains four things:

- **the connection to the platform MCP.** The address comes from
  `OPENAPPS_MCP_URL` (the default is the local stack,
  `http://localhost:8080/mcp`), the token from `OPENAPPS_TOKEN`. The plugin
  sends your token as a bearer header to whatever address `OPENAPPS_MCP_URL`
  names, over plain `http` too; it cannot check the address for you. Use an
  `https://` address for anything other than `localhost`.
- **the skill `build-platform-app`** with the rules of the platform.
- **four commands:** `/openapps:new-app`, `/openapps:change-app`,
  `/openapps:status` and `/openapps:sync`.
- **the git credential helper** `bin/git-credential-openapps`, so your
  assistant can push app repos without Git credentials of its own.

## Install

In Claude Code:

```text
/plugin marketplace add jonasqz/openapps
/plugin install openapps@openapps
```

If you installed an older version, update it with
`/plugin update openapps@openapps`, otherwise the new commands are missing.

## Connect

Every assistant needs its own agent access. Create it in the admin under
"Agents" or have it created through the MCP. The token is shown exactly once.
It belongs in your environment, not in a repo and not in a chat.

Locally, the token of the agent `operator` is already in a file:

```bash
export OPENAPPS_TOKEN="$(cat infra/lokal/.agents/operator.token)"
```

On a server, add the address:

```bash
export OPENAPPS_MCP_URL="https://<control-plane>/mcp"
```

Always use `https://` here. The MCP connection sends `OPENAPPS_TOKEN` to this
address as it is, so an `http://` address on a network puts your token on the
wire in clear text, and a wrong host receives it. Only the git credential
helper refuses `http` for hosts other than `localhost`; the MCP connection
does not.

Then start `claude` and check with `/openapps:status` what your access allows.

## Push app repos

On a server every app has its own Git repo. Your assistant does not need a
Git token of its own: the platform issues one per push, for exactly one repo,
valid for at most an hour, and only if your agent access has `write` on that
app. Revoking the grant revokes the token.

The helper `bin/git-credential-openapps` (Node, no dependencies) speaks git's
credential protocol. It reads `OPENAPPS_MCP_URL` and `OPENAPPS_TOKEN`, asks
`POST <platform>/api/git/credentials` for a token and hands it to git only. It
never prints, logs or stores the token, and it refuses to send your agent
token over plain `http` except to `localhost`.

Put the helper on your `PATH` once, for example:

```bash
ln -s "<path to the plugin>/bin/git-credential-openapps" ~/.local/bin/
```

Then the MCP tool `get_repo_access` gives the clone URL, the host of the repo
and the lines for one app. They only change the config of that repo, and only
for that host (here `github.com`):

```bash
git -c 'credential.https://github.com.helper=' -c 'credential.https://github.com.helper=openapps crm' clone <cloneUrl>
cd crm
git config --local 'credential.https://github.com.helper' ''
git config --local --add 'credential.https://github.com.helper' 'openapps crm'
```

The empty value first keeps other helpers (such as the macOS keychain) from
storing the short-lived token. Scoping the helper to the host means git never
asks it for a submodule or remote elsewhere. The helper checks this itself as
well: the platform names the host of the app repo with each token, and if git
asks for a different host, the helper answers nothing and the token goes
nowhere. Clones set up with the older, unscoped lines
(`credential.helper 'openapps <app>'`) keep working, but set them up again
with the scoped lines. If the platform has no GitHub
App set up yet, `get_repo_access` says so in `writeAccess`; locally, apps are
folders and need no push.

## Sync a session

`/openapps:sync` keeps your assistant and the platform in step. It syncs
results, never the chat itself.

- `/openapps:sync pull <topic>` before work: searches all apps and the team
  memory for the topic and summarizes what exists, with links.
- `/openapps:sync push` after work: proposes what to file (open tasks,
  decisions as wiki pages, short notes for the team memory, links between
  objects) and files only what you confirm.

Personal preferences stay in your assistant's own memory. Secrets and
transcripts never go to the platform.

The command needs these grants for the agent access, and skips any part
whose grant is missing:

| What            | Grant                                                                                                                                 |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Search          | `read` on each app, and `execute` on its search tool: `tasks.search`, `crm.search`, `wiki.pages.search`, `knowledge.documents.search` |
| Open references | `execute` on each app's resolver tool: `tasks.tasks.resolve`, `wiki.pages.resolve`, `crm.crm.resolve`                                 |
| Team memory     | `execute` on tool `platform.recall` and `platform.remember`                                                                           |
| Tasks           | `execute` on tool `tasks.tasks.create`                                                                                                |
| Decision pages  | `execute` on tools `wiki.pages.create` and `wiki.pages.update`                                                                        |

Without the search tool grant an app is skipped silently: `search` then
answers with an empty `searched` list. Without a resolver grant a reference
comes back as `restricted`.

### Alone or as a team

Alone, one agent access for your assistant is enough. In a team, every
person gets their own agent access, never a shared token: the audit log then
shows whose assistant did what, and access can be revoked for one person.
Everyone installs the same plugin, so every assistant follows the same rules.
The team memory and the wiki replace scattered local notes.

## What the assistant may do

Only what its agent access allows. The platform checks every call and writes
it to the audit log. The plugin grants no permissions, it only connects.
