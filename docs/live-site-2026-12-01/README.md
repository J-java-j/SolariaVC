# What is live on 2026-12-01: the website and the Team Portal's checker

For Daniel, at his ask ("push all your frontend and backend code that's currently live to a separate branch").
Nothing was merged or redeployed.

This branch is `fix/live-site-2026-11-24` (`be56703`, the Nov 24 fixes) plus one commit for each website revision
deployed since, in order. The last one is live now.

| Commit | Website revision | Live from (ET) | What it adds |
| --- | --- | --- | --- |
| `35d15a2` | `solariavc-owner-panel-20261129` | Nov 29, 1:43 PM | The terminal's panel on the Owner dashboard; the checker names who passed |
| `05382b6` | `solariavc-login-button-20261130` | Nov 29, 11:55 PM | A Log in button in the main site's header |
| `12becf6` | `solariavc-sign-up-link-20261130` | Nov 30, 5:07 AM | The Owner's sign-up link, each request approved by the Owner |
| `bcf386b` | `solariavc-delete-account-20261130` | Nov 30, 8:29 PM (live now) | Delete for inactive accounts in Manage Staff and Manage Board Admins |

Each commit message says what changed and why.

## One change the patches had missed

The sign-up link's commit also adds `staff-service/join.js` to the Dockerfile's copy list. `api.js` imports that file.
The live image has it because it was copied onto the image directly, but the source change missed the Dockerfile line,
so a build of the source alone would have failed to load the portal's API.

## Checked against the live image (2026-12-01)

- **Server.** Every file under `server/` and `staff-service/` in the live website image (`team-login@sha256:8eb0cd11…`)
  matches this branch: 11 byte for byte, 26 apart from line endings (your image's files have CRLF). Two differ, both
  from before Nov 24 and unchanged since your `7c07a40`: `staff-service/package.json` (git's test script also runs
  `invitation-delivery.test.js`) and `package-lock.json` (git has npm's `"peer": true` markers).
- **Page files.** This branch built with the portal on (`VITE_TEAM_PORTAL_ENABLED=true` and the live page's own
  Firebase web key and tenant) makes 258 files, all in the live image: 255 byte for byte, 3 apart from line endings
  (`card/index.html`, `card/karl/index.html`, `favicon.svg`). The live image also holds 17 older page files (14 scripts,
  3 stylesheets), kept for tabs that were open before a deploy, and the old static `sitemap.xml`, which is never served:
  the server answers `/sitemap.xml` itself first.
- **Dockerfile.** It now copies the same 14 `staff-service` files the live image has, and every file the server and the
  checker import.
- **Tests.** `npm test`: 92 of 92.

## The checker (`solaria-team-prod-verifier`)

It runs `node staff-service/verifier.js` from its own image: your image of Nov 23 plus `verifier.js`, `identity.js` and
`check()` in `hosted-terminal.js` as in `35d15a2`. Its other files are your Nov 23 copies. In this branch,
`hosted-terminal.js`, `provider.js` and `invitations.js` are newer than the checker's:

- `hosted-terminal.js` adds only website changes: a passed `/me` remembered for 10 s, a ticket the portal's server
  hands over itself, `end(uid)`, and a deleted account read as no sign-in.
- `provider.js` has the Nov 24 "any email" change.
- `invitations.js` is your own change after Nov 23.

A checker built from this branch gets those newer copies.

## Settings beyond your own revisions

Compared by name with `solariavc-00133-pk4` and `solaria-team-prod-verifier-00001-qg4`:

- Website: `TEAM_SIGN_GATE=off` (Solaria Sign's own emailed link decides who signs in; Johnson's choice on Nov 24).
  `TEAM_INVITE_EMAILS` also has a `*` entry (any address can be added; Johnson's choice). That one is a value, not a new
  name.
- Checker: `TEAM_TERMINAL_IDENTITY=on` (its 204 names who passed, so the terminal takes the portal's sign-in in place of
  its own passwords).

The terminal's side of the one sign-in (its portal gate) is not in this branch. It belongs to the terminal's own code,
which is in Johnson's private repository: that change (Nov 29), with the rest of the terminal as live on Dec 1, was
pushed there on Dec 1 to a branch of its own, `terminal-live-2026-12-01`, not merged. Ask Johnson if you need it.
