# Remote relay with end-to-end encryption — design

Status: implemented (R1–R3), verified end to end in Chromium and WebKit; a real iPhone
and a deployed relay are not yet tested. Replaces Tailscale as the way to follow and
drive local sessions from a phone; Tailscale remote access (PR 194) stays as an option.
Deploying: [remote-relay-deploy.md](remote-relay-deploy.md).

## Where it lives

| Piece | Files |
|---|---|
| Noise IK / IKpsk2 (X25519, AES-GCM, SHA-256) on WebCrypto, shared by both ends | `lib/relay/noise.ts` (+ cacophony vectors in `__fixtures__/`) |
| Tunnel frames | `lib/relay/frames.ts` |
| Relay server, Docker, compose with Caddy | `relay/` |
| Desktop connector, storage, request mark, runtime | `lib/relay/connector.ts`, `store.ts`, `mark.ts`, `runtime.ts`; boot in `instrumentation-node.ts` |
| Settings and routes | `components/RelaySection.tsx`, `app/api/relay/**` |
| Phone client, shell, tunnel worker, build | `lib/relay/phone-client.ts`, `relay-shell/`, `scripts/build-relay-shell.mjs` (`npm run relay:shell`) |
| Device account (several computers, one list of phones) | `lib/relay/account.ts`, the account parts of `relay/server.mjs` and `connector.ts`, `app/api/relay/account/**`, `relay-shell/desktops.ts` |
| One computer showing another | `lib/relay/peer-proxy.ts`, `openRelayPeer()` in `runtime.ts`, `app/api/relay/peers/[id]`, the group entries of the backend menu in `src-tauri/src/backend.rs`, `components/desktop/ComputerSwitcherRow.tsx` |
| Tests | `lib/relay/*.test.mjs`, `relay/*.test.mjs`, `relay-shell/*.test.mjs`, `e2e/relay.mjs` and `e2e/relay-account.mjs` (browser, production build) |

## Goal and threat model

The user's phone, anywhere, uses the full Pi UI served by their own computer. The
computer opens no port and needs no public address. A relay server the user rents
forwards traffic.

| Party | Trusted with | Must not be able to |
|---|---|---|
| Desktop Pi | everything (it runs the agent) | — |
| Paired phone | owner-level access (same as the computer's own window) | — |
| Relay server | availability, the agent id, traffic volume and timing; with a device account, the names and public keys of its computers and phones, and taking any of them off | read or alter any request, response or page code; run commands; put a computer or a phone on the account |
| Entry host (static site serving the phone shell) | the shell's code | it is trusted code; it must be separate from the relay so a relay compromise cannot swap it |
| Network, push services | nothing | read anything (TLS, Noise, Web Push encryption) |

A relay that serves the page code could rewrite it and defeat any encryption, so the
phone's code comes from a separate static **entry host** (GitHub Pages or any static
host the user controls, at an origin root). The relay only ever sees ciphertext.

## Architecture

```
Phone browser (origin E = entry host)                 Relay (wss)              Desktop Pi
┌───────────────────────────────────────┐
│ /__shell/  trusted shell: Noise + WS ─┼──── ciphertext ───▶ forwards ◀── outbound wss ── connector
│   └ <iframe src="/">  the Pi web app  │                     by agent id                  │
│ service worker: every fetch of the    │                                                  ▼
│   iframe → shell → tunnel; push       │                                     http://127.0.0.1:<port>
└───────────────────────────────────────┘                                     (Next server, prod build)
```

- **Shell** (`/__shell/`, served by E): holds the WebSocket to the relay and the Noise
  session. Hosts the app in a full-screen iframe.
- **Tunnel service worker** (scope `/` on E): intercepts every request the app makes
  (documents, scripts, `fetch`, `EventSource`) and hands it to the shell over a
  `MessageChannel`; streams the response back as a `ReadableStream`. Also handles Web Push.
- **Relay** (`relay/`, Node + `ws`, Docker): pairs one desktop connection with its phone
  connections by agent id and copies opaque frames. Stateless apart from the registry of
  agent public keys.
- **Connector** (desktop, in the Pi server process): keeps the outbound connection,
  terminates Noise, replays each tunneled request against the local Next server, streams
  the response back.

## Crypto

All primitives come from WebCrypto (`crypto.subtle`), available in browsers and in
Node, so one TypeScript module runs on both ends.

- **Handshake: Noise `IK`** (`-> e, es, s, ss` / `<- e, ee, se`), the standard
  `Noise_IK_25519_AESGCM_SHA256`: the phone knows the desktop's static key from pairing
  and sends its own encrypted in the first message; the desktop accepts it only if it is
  a paired device. Mutually authenticated and forward secret. The implementation matches
  the cacophony test vectors for `IK` and `IKpsk2` byte for byte. (The first draft planned
  `KK` over P-256; WebCrypto X25519 in Safari 17 and Chrome 133 made the standard,
  vector-checked suite possible.)
- **Transport:** the two `CipherState`s from `Split()`; 64-bit counters as nonces; any
  decrypt failure or counter gap closes the session.
- **Keys:** desktop static key in `~/.pi/agent/pi-web/relay-identity.json` (0600). Each
  phone generates its static key and keeps it in IndexedDB on E (see "Device key storage").
- **Relay login:** the desktop proves its agent id (hash of its relay-auth public key) by
  signing a relay challenge (ECDSA P-256). Registering a new agent needs the relay's
  admin token, so strangers cannot use the relay.

### Pairing

1. Desktop Settings shows a QR: `https://<E>/__shell/#pair=<relay, agent id, desktop
   static public key, pairing id, one-time 256-bit secret>`. The fragment never reaches E
   or the relay; the shell drops it from the address bar at once. It expires after 5
   minutes and pairs one phone.
2. The phone creates its static key and runs Noise `IKpsk2` with the secret as the psk
   (first byte `2` and the pairing id, in clear, select the ticket).
3. `IKpsk2` mixes the psk in only at the second message, so the desktop's side of the
   handshake completes without proof that the phone holds the secret. The phone's first
   transport message (`PairRequest {name}`, keys derived from the psk) is that proof; only
   then does the desktop show "Allow <name>?" and burn the ticket. (A test caught the
   first version accepting the request before the proof.)
4. On Allow the desktop stores the device key. Devices are listed and revocable in
   Settings; revoking closes that device's sessions and stops its pushes.

Normal sessions run Noise `IK` (first byte `1`): the desktop accepts only a static key
that is in its device list, read from disk on every handshake.

### Device key storage on the phone

The shell keeps a non-extractable `CryptoKey` in IndexedDB where it survives the round
trip; it probes that first (`canKeepCryptoKeys`), because Playwright's WebKit stores a
CryptoKey as null and a phone would forget its pairing on reload. Where the probe fails,
the key is kept as raw bytes. Requires X25519 in WebCrypto: iOS 17 / Chrome 133.

The key lives in the storage of whatever opened the shell. An iPhone Home Screen app has
storage of its own, apart from Safari's (seen on a real iPhone, 2026-12-28: paired in
Safari, the installed app opened unpaired), and no QR scan can open that app. So the
unpaired screen takes a pasted pairing link, and the pairing page in a browser tab offers
to copy its link rather than use the one-phone ticket there.

## Desktop side

- Tunneled requests reach Next from 127.0.0.1, so the connector marks them: it strips any
  client-supplied `x-pi-relay-*` headers and adds the device id plus a per-process secret
  (as with the desktop token). `proxy.ts` treats a valid mark as an authenticated **remote**
  request: `isLocalRequest()` is false (no remote-access or chat-unlock changes), native
  dialog routes stay refused.
- `PwaRegistration` must not register `/sw.js` inside the tunnel (it would replace the
  tunnel worker on E): skip when the page is framed.
- Push: the app's existing subscribe flow runs inside the iframe against the tunnel
  worker's registration, so subscriptions carry E's origin and the device id; the desktop
  sends Web Push directly (no relay). The tunnel worker carries the push and
  notification-click handlers from `public/sw.js`.

## Device account

Several computers of one person share an **account** on the relay: a list of the
computers and of the paired phones. A phone paired with any computer reaches all of
them, and the shell's menu switches between them. The desktop app does the same from
the computer's name at the top of the sidebar (see "Computer to computer" below).

The relay stores and hands out the list, shows who is online, and cuts off whatever is
taken off it. It cannot add to it. A phone has owner-level access and the relay is a
machine on the public internet, so "who may connect" is never the relay's word:

| | Who decides | How the others know |
|---|---|---|
| A phone joins | the computer it paired with (QR ticket, approve, six-digit code, as before) | that computer signs a new list |
| A computer joins | a computer already on the list, in its own window | it signs a new list |
| Anything leaves | any computer on the list, or the relay by dropping it | the signed list; the relay also disconnects it at once |

### The list

One JSON document (`AccountDoc` in `lib/relay/account.ts`), at most 48 KiB, 16 computers
and 32 phones: the account id, a version number, the account's public key, the computers
(agent id, name, signing key, Noise key), the phones (id, name, Noise key), and the
account's secrets sealed once per computer. It is signed with the **account key** (ECDSA
P-256), whose private half only the computers hold, inside those sealed secrets (X25519
ephemeral-static, HKDF-SHA256, AES-256-GCM, bound to the account and the computer).

A computer takes a list only when all of these hold (`verifyEnvelope`):

- the signature verifies under the account key it has pinned, or under a newer key
  reached from that one by a chain of rotation links, each signed by the key before it;
- the account id is the one it joined (the id is the hash of the first key);
- the version is not older than the newest it has seen (it keeps that on disk in
  `relay-account.json`, so a relay cannot roll the list back to bring a removed phone back);
- it is on the list itself, and can open its sealed copy of the secrets.

A list that fails is refused and reported in Settings; the computer keeps the last good
one. Each computer mirrors the verified phones into `relay-devices.json`, which is what
the Noise responder and every existing check already read.

### Joining

The join token (`pij1_…`, copied from a computer on the account) carries the relay
address, the entry page, the account id and a **join secret**. From the secret:

- `joinId`, shown to the relay, which holds only its hash: it lets an unregistered
  computer wait at the relay without the admin token;
- `requestKey`, an HMAC over the join request, so the relay cannot make up requests;
- `pinKey`: the list carries an HMAC of the account key under it. That is how a
  newcomer, who has no key pinned yet, knows the list it is handed is the real account's
  and not one the relay wrote.

The newcomer sends a request (name, keys, HMAC); the relay passes it to the computers
online; one of them shows it and, on **Allow**, signs a list that includes the
newcomer and seals the secrets for it. The token alone admits nobody: without the click
the newcomer stays in the "waiting" state, in which no phone can reach it.

Removing a computer replaces the account key (with a rotation link, so the others
follow) and the join secret, so the removed computer can neither sign lists nor let
others in; the relay unregisters it. A computer that leaves by itself keeps neither.
A relay that lost its data takes the list back from the first computer that reconnects:
the list is signed, so the relay has nothing to decide.

What the relay can still do: refuse service, hide a newer list from a computer that was
offline (it then keeps accepting a phone removed in the meantime until it sees the
newer list; a phone removed while all computers are online is cut off everywhere at
once), and see names and public keys.

### On the phone

After connecting, the shell asks the computer it is connected to for the others
(`GET /api/relay/account` through the tunnel: names and Noise keys) and keeps the answer;
it trusts it as it trusts that computer, never the relay. Switching reconnects to the
other computer with the same phone key and that computer's Noise key.

Every computer's app runs on the same origin, so the state the app keeps in the browser
would mix. On a switch the shell sets one computer's `localStorage` aside (in its
IndexedDB) and brings the other's back, before the app loads; `sessionStorage` is
cleared. Keys that describe the phone itself (theme, language, text size: `SHARED_KEYS`
in `relay-shell/desktops.ts`) stay put; any key not on that list belongs to one computer.

Web Push: a phone has one subscription for the entry page, so the computers of an
account push with one VAPID key pair, kept in the account's secrets (the creating
computer's). Through the relay `/api/push/config` hands out that key; a computer's own
browser and Tailscale phones keep the computer's own key. A phone gets notifications
from the computers it has opened at least once, since the app registers its subscription
with the computer it is talking to. A computer taken off the account still knows the
shared push key: it could send notifications to those phones, nothing more.

### Computer to computer

The desktop app of one computer shows another computer of its account, so sessions on
any of them are managed from whichever is at hand. Nothing new is trusted for this: the
list already names every computer's Noise key, so a computer accepts a session from a
key on the list the same way it accepts a paired phone (`peerByNoiseKey()` in the
connector). The requests arrive marked as relay requests, so on the computer being shown
they are never local: its relay settings, pairing and group membership stay its own.

The computer that is looking opens that session itself, with its own key, and puts it
behind a port on 127.0.0.1 (`lib/relay/peer-proxy.ts`):

```
window ──http──> 127.0.0.1:<port> (this computer's Pi server)
                    └─ Noise IK session, as a phone would ──> relay ──> the other computer
```

- `POST /api/relay/peers/<id>` (local-only) starts the listener and answers with its
  address; the desktop shell loads it in its remote window. The local server keeps
  running, so nothing restarts and this computer's own sessions carry on.
- The port answers only requests for its exact `127.0.0.1:<port>` authority, refuses
  another origin's writes and cross-site requests, and is not reachable from the
  network: the same exposure as the Pi server's own port.
- One port per computer, remembered in `relay-peers.json`, so the window keeps its
  origin and with it the drafts and last session it stored for that computer. A separate
  origin per computer is also what keeps their browser state apart here; the phone needs
  the storage swap above only because its shell has one origin.
- The target is looked up from the signed list for every connection. A computer taken
  off the list stops being reachable in both directions: the others close its open
  sessions (`dropStalePeers()`), and its port on them answers "no longer in this device
  group". An offline computer gets a page that retries.

In the desktop app the computer's name at the top of the sidebar (shown once the group
has two computers) opens a menu of this computer and the others of the group. Choosing
one swaps windows without a restart. A computer on its own has no menu. The app no
longer connects to a server by its address (the saved "backends" of 0.9.8 and earlier):
a server is reached by putting it in the device group.
The computer shown last is remembered (`peer` in the app's `backends.json`) and shown
again at the next launch; this computer's own server still starts first, since it
carries the connection. A remembered computer that has left the group is forgotten, and
the app opens on its own computer.

A server without a window (Docker) joins with `PI_RELAY_JOIN_TOKEN` (and optionally
`PI_RELAY_COMPUTER_NAME`), read at startup and removed from the environment; it asks
like any other computer and waits for an **Allow** on a computer of the group.

Verified by `lib/relay/account.test.mjs`, `relay/account.test.mjs`,
`lib/relay/connector-account.test.mjs` (real relay and connectors, including a relay
that lies), `lib/relay/peer-proxy.test.mjs` (two computers through a real relay) and
`e2e/relay-account.mjs` (three Pi servers, Chromium and WebKit: the phone switching, a
desktop window on another computer, a server joining from its environment). The native
menu and window swap in `src-tauri/src/backend.rs` have unit tests for what they parse;
the window swaps were run with the real app against three Pi servers and a relay
(2026-12-29), replaying menu choices with `PI_DESKTOP_BACKEND_SCRIPT` (debug builds
only: `peer:<id>`, `local`, `wait:<seconds>`): this computer → a second → a third →
back → the second again, the remembered computer reopened at launch, and an id that is
not on the list falling back to the local window. Opening the menu itself and reading
its entries are checked by hand.

### One sidebar

The sidebar of a computer lists the projects and sessions of every computer of its
group, so nobody has to switch first to see what is running where. Each project of
another computer carries that computer's name; the projects of the computer the person
sits at carry none. On a phone nobody sits at a computer, so every project is named.

The page gets the other computers' lists itself, through a route of the computer it was
served by: `ANY /api/relay/peers/<id>/x/api/...` (`app/api/relay/peers/[id]/x`) is the
same API call answered by computer `<id>`, sent over the computer-to-computer session
above. It forwards only `/api/...`, never `/api/relay/...` (no hop on to a third
computer) and never `/api/models/shared` (below); it passes on a short allowlist of
request headers, so this computer's cookies and tokens stay here. On the other computer
the call is a relay request from a computer of its group: never local.

- `hooks/usePeerComputers.ts` reads who is in the group (`GET /api/relay/account`) and,
  per online computer, its `/api/sessions`, `/api/sessions/ui-state` and the
  `/api/agent/running/events` stream. `lib/peer-projects.ts` turns that into rows as that
  computer's own sidebar orders them: its saved order, pinned projects first, without
  what it archived or its scheduled runs.
- The rows only open (`components/PeerProjects.tsx`). A row asks the window to show that
  computer at that session or folder; there the row has its menu, its unread mark and
  every other action. So pins, archive, renames and unread state stay each computer's
  own, and nothing is written across computers from a list.
- Who can show another computer (`lib/computer-host.ts`): the desktop app marks its
  windows with `window.__PI_COMPUTER_HOST__` (the window for another computer also names
  the computer the person sits at) and a row navigates to
  `https://pi-desktop.invalid/open-computer?id=…&path=…`, which the shell intercepts
  (`src-tauri/src/backend.rs`); the phone's entry page exposes
  `__piShellOpenComputer(id, path)` to the app it frames. Both accept only a computer of
  the list and an app page (`/`, `/?session=…`, `/?cwd=…`). A plain browser tab has
  neither, so it lists no other computers: a row there could not open.
- The order is the same from every seat: the computer the person sits at first, then
  the others by name. The page of another computer therefore draws the seat's projects
  above its own.
- The desktop app keeps the window's frame (position, size, maximized, full screen)
  when it swaps between this computer's window and the window for another computer.
- An offline computer is one dimmed row; its sessions are not shown from a stale copy.
  Every computer of the group has to run a version with the forwarding route; an older
  one is listed as "loading" and opens from its row as before.

### Shared models

A device group can share one set of models (Settings › Remote relay, **Shared models**):
the API keys, the custom providers (`models.json`), the downloaded catalogs, which
models are enabled and the default. It is one switch for the whole group, turned on or
off on any of its computers, and from then on every computer holds the same set in its
own files and a change made on any of them reaches the others (`lib/shared-models.ts`).
No computer is the source.

- **Each value carries who set it last.** What a computer knows of the set is a list of
  items (`key:<provider>`, `models`, `store`, `default`, `thinking`, `enabled`), each
  with a counter and the computer that set it; where two computers meet, the later item
  wins, value by value. So two computers that changed different things while apart both
  keep their change, and for the same value the later change stands. A removed value is
  an item too, so a key removed on one computer is removed on the others.
- **A change here is whatever differs from last time.** Nothing writes "to the set":
  the routes, the settings and the `pi` CLI change this computer's files as before. A
  round compares the files with what they were when it last looked (`seen`) and stamps
  what differs; what the other computers set later is written into the files.
- **A round** asks every online computer of the group for what it knows
  (`GET /api/models/shared`), merges, writes, and tells a computer that lacks something
  to ask now (`POST /api/models/shared`). Rounds run when models are used (at most once
  a minute), when Settings open, right after a change on this computer, and when told.
  A computer that was away catches up the next time it uses a model.
- **Joining a set.** A computer that comes to a set that exists (or to one started
  again) takes the set's values where it has them and adds what only this computer has;
  the computer that turns sharing on starts the set with its own files. What the set
  replaced on a computer that came to it is kept in
  `pi-web/shared-models-replaced.json`. Turning it off stops it for the group: every
  computer keeps the keys and models it has then.
- **Sign-ins are not copied.** Refresh tokens of the subscription sign-ins are
  single-use: two computers refreshing would sign each other out. A computer uses its
  own sign-in where it has one. Where it has none, it borrows the current access token
  from a computer of the group that is signed in and online (sent with the answer above,
  renewed first when less than 20 minutes remain), keeps it under
  `<agent dir>/pi-web/shared-models/sign-ins.json`, and asks again before it runs out:
  the model runtime's credential store is this computer's `auth.json` with the borrowed
  sign-ins behind it (`credentialStore()`), and for a borrowed one the SDK's "refresh
  under the lock" call becomes "ask that computer". A borrower never receives a refresh
  token and lends nothing on. With that computer away, a borrowed sign-in works until
  its token runs out; then the request fails naming the computer, and signing in on
  this computer makes it independent. Signing out of a borrowed sign-in signs out on
  the computer that holds it (`POST /api/models/shared/sign-out`).
- **A sign-in stands in front of the group's key.** On a computer signed in to a
  provider, `auth.json` holds the sign-in, not the group's API key for it. That is not
  a removal for the others, and the key comes back when the computer signs out.
- **Only the servers of the group may ask.** `/api/models/shared` and the routes under
  it answer only a request the connector marked as coming from a computer of the list
  (`relayPeerOf()`, `lib/relay/mark.ts`; a phone's session has no such mark, and a client
  header of that name is dropped). The forwarding route and the local port for another
  computer both refuse the paths, so no page reads another computer's keys, on a
  computer or a phone. The switch itself (`PUT /api/models/sharing`) is for a computer's
  own window, like the group's other settings.
- `createAppModelRuntime()` is where the borrowed sign-ins take effect, for every
  runtime in the app; everything else is in the files pi reads anyway, so the `pi` CLI
  on that computer sees the group's keys and models too.

Limits: a key written as an environment variable or a command (`$NAME`, `!command`) and
a provider at a `localhost` address only work on the computer they were written for; the
`pi` CLI does not see borrowed sign-ins; sessions already open keep the runtime they
started with; a computer on 0.9.9 does not take part (it is named in Settings as not
answering) and what it had chosen there, to use one other computer's models, ends with
its own choices put back.

Verified by `lib/shared-models.test.mjs` (computers changing the set together and
apart), `lib/shared-models-runtime.test.mjs` (the SDK's real model runtime on this
computer's real files with a borrowed sign-in: renewal, expiry with the other computer
away), `lib/relay/peer-forward.test.mjs`, `lib/peer-projects.test.mjs`,
`lib/computer-host.test.mjs` and `e2e/relay-account.mjs` (the merged sidebar in a
desktop window, in the window for another computer and on a phone; the set turned on
from the computer with no models, changed from either, a sign-in borrowed and signed
out from the borrower, and turned off from the other).
The window swap was run with the real app (debug build, 2026-12-29) against three Pi
servers and a relay, replaying a page's requests with `PI_DESKTOP_BACKEND_SCRIPT`
(`open:id=…&path=…`, `frame:<x>x<y>x<width>x<height>`): a session of another computer,
back to this computer's session, a third computer, a folder of the second, and back.
At every step one window was on screen, at the frame the previous one had. What the
page shows after the swap is covered by the browser run above, not by this one.

### Shared subagents

A device group can also share one set of subagent configuration (Settings › Remote relay,
**Shared subagents**, next to Shared models): the user-level profile files in
`<agent dir>/agents/*.md` and the group-relevant parts of `<agent dir>/agents/settings.json`
(today `builtInEnabled` and each name in `disabledBuiltIns`, one item per built-in profile
that is switched off). It is a separate switch for the whole group, turned on or off on
any computer of it, and built on the same sharing engine as Shared models
(`lib/shared-set.ts`, `lib/shared-subagents.ts`): items carry a counter and the computer
that set them, the later one wins item by item, a removal is an item too, a round compares
this computer's files with what it was last seen as, a newcomer takes the set's values and
adds what only it has, and what the set replaced is kept aside.

- **What is shared and what is not.** Each profile file is one item (`profile:<name>`, raw
  file text; the profile's model override, tools, MCP switch and skill/extension lists are
  inside it). Built-in profiles are not copied: only their settings entries travel
  (`builtin:<name>` when switched off; re-enabling is a removal item). Project and
  workspace profiles (`.pi/agents/*.md`, `.agents/agents/*.md`) and machine-specific values
  in `agents/settings.json` — `maxConcurrent` (10 on one Mac, 20 on another), `version`,
  and any unknown key — are never shared; a write preserves them. There is no separate
  "default agent" key in `agents/settings.json` today: the default subagent type is
  `general-purpose` while that built-in is enabled, which `builtin:general-purpose` covers.
- **First state and first round.** A group that already has Shared models on has Shared
  subagents start ON on each computer after the update (the state file is absent until the
  first round; an explicit Off is remembered and is not turned back on). The first round
  MERGES: a profile only one computer has is added everywhere; if the same name differs,
  the newer file (file mtime carried as the item's counter) wins on every computer; the
  replaced file is kept under `<agent dir>/pi-web/shared-subagents-replaced/<timestamp>/`
  (mode 0700, `replaced.json` and `<name>.md`, mode 0600). Nothing is deleted by the first
  round.
- **Later changes and removals.** Saving, deleting or toggling a profile or a built-in on
  any computer pokes the others to run a round now; a deleted profile is a removal item
  and is removed on the others (their old file is kept in the same backup directory). Two
  computers that changed different things while apart keep both changes; for the same item
  the later counter wins.
- **Mixed versions during the rollout.** Subagent sharing has its own state file
  (`pi-web/shared-subagents.json`) and its own peer routes (`/api/subagents/shared`,
  `POST` to poke) separate from Shared models (`/api/models/shared`). A 0.9.11 computer
  knows none of them: it answers 404 to the subagent route, does not receive or lose new
  items, and keeps sharing models exactly as before. A new computer talking to an old one
  keeps its own subagent items (silence is not a removal), names the old computer in the
  switch's "may need an update" hint, and its model sharing keeps working; the old computer
  starts taking part in subagent sharing only after it is updated.
- **Only approved group members, bounded and cleaned.** `/api/subagents/shared` and
  `/api/subagents/sharing` refuse anything except a relay-marked request from a computer of
  the same device group (`relayPeerOf()`), and the path is in `isServerOnlyPeerPath()` so
  pages, phones, the forwarding route and the local peer port cannot reach it. Incoming
  profile keys must be clean names (`[A-Za-z0-9][A-Za-z0-9._-]{0,127}`, lowercased, no path
  parts or NUL); a profile is at most 256 KiB, a set holds at most 100 profiles, settings
  are at most 256 KiB, and an answer over those bounds is refused rather than truncated. A
  profile file is an instruction that runs with that computer's permissions, so these rules
  are enforced before writing anything (atomic private writes; no project paths).
- **A profile naming something this computer lacks still arrives.** The Agents settings list
  marks it "Not fully usable" with the missing items, and running it keeps the existing
  fallback behaviour: a missing **model** refuses the run with `Subagent model not found:
  <ref>` (only a profile with no `model` uses the parent model); unknown **tools** are
  dropped when the profile is parsed and missing extension/MCP tools simply stay out of the
  child's active tools (a shell name resolves to the platform shell); a missing **skill**
  becomes `Skill "<name>" not found in SDK discovery.` in the child prompt and the rest
  load; a missing **MCP server** is not connected, the child waits only for the servers it
  has, and the run continues without its tools. Changing the profile applies to new
  children.

Limits: profiles are read from the global `agents/` directory only; changes made by the
`pi` CLI are picked up at the next round/answer comparison. A malformed
`agents/settings.json` fails the round (status error) instead of overwriting the file.

Verified by `lib/shared-subagents.test.mjs` (first merge, conflict, backup, removal,
joining, mixed versions), `lib/shared-subagents-local.test.mjs` (real files, no project or
machine-only values, availability), `lib/shared-mixed-versions.test.mjs` (an old 0.9.11
answer next to the new set), `lib/shared-models.test.mjs` (models behaviour unchanged) and
`lib/relay/peer-forward.test.mjs`.

## Spike results (2026-11-02)

Prototype in the scratchpad (no crypto, one local process standing in for relay +
connector), driven by Playwright against the production build:

| Check | Chromium | WebKit (iPhone 14 profile) |
|---|---|---|
| Full app loads and hydrates through the worker | 918 ms | 986 ms |
| POST with JSON body | ✓ | ✓ |
| SSE delivers start and end of a real run | ✓, no measurable lag | ✓, no measurable lag |
| Page errors | none | none |

Findings that shape the design:
- **Production builds only.** `next dev` stalls behind the tunnel (Turbopack's dev runtime
  needs its HMR WebSocket). The desktop app runs a production build, so this is fine.
- **Service workers cannot carry WebSockets.** The app has none: terminals, file watch,
  OAuth sign-in and session events are all SSE + POST, so every feature tunnels.
- The app's own service worker registration must be blocked inside the tunnel (seen live).
- Cookies set by tunneled responses are ignored; the web password is not used through the
  relay (device keys replace it).

Not yet verified: a real iPhone (service-worker lifetime during long streams, behaviour
when the PWA is backgrounded), and Safari's handling of very large responses.

## End-to-end results (2026-11-03)

`node e2e/relay.mjs` (production build, real relay, shell on its own origin), Chromium
and WebKit with the iPhone 14 profile, all passing: pair from the QR link and approve on
the desktop; the app loads and hydrates through the tunnel; POST reaches its route; the
relay, pairing and remote-access settings refuse the phone (403, `local: false`); SSE
streams; reload reconnects with the stored key; a cross-site form POST to the entry host
is refused by the tunnel worker; a removed phone is shut out. Node tests add byte-exact
Noise vectors, relay routing and limits, and a man-in-the-middle tap showing the relay
never sees request paths, headers, bodies, device names or the relay mark.

## Independent review and mutation testing (2026-11-03)

An adversarial review found no break in the Noise core, the pairing proof, or the
mark / desktop-token guards, and ten weaker points, all fixed with tests:
the mark secret moved from `process.env` (inherited by the agent's shell) to a
`globalThis` symbol and is accepted only from the connector's own loopback requests;
nonces are reserved before awaiting; a phone counts as connected only after its first
valid frame (a replayed handshake used to); a six-digit code from the handshake hash is
shown on both ends while pairing, and a new QR retires older ones; the relay keeps
authenticated phones apart from strangers (the oldest stranger makes room, a byte budget
before authentication, backpressure) and reports "not paired" as its own close code
(4001); a pairing link on a paired phone needs an explicit replace; the shell frames only
app pages from an outside `?path=` (a link could otherwise run `/api/…` GETs with the
owner's authority) and refuses to run framed; malformed headers and duplicate ends no
longer strand or repeat requests.

Mutation testing reverts each security check alone and requires a failing test: 34 relay
mutants and 25 remote-access mutants, all killed. One equivalent mutant is left out: the
relay's guard against a replaced desktop socket writing, which the relay's own close makes
unreachable in practice.

Not verified here: a real iPhone (service-worker lifetime during long streams, behaviour
when backgrounded, whether Safari keeps the CryptoKey or the raw-key fallback runs), a
deployed relay behind Caddy, and `docker build` (no Docker daemon was running; the image's
steps were reproduced by hand).

## Phases

| Phase | Scope | Proof |
|---|---|---|
| R1 transport | framing (multiplexed streams, backpressure, cancel), relay server, connector, shell + worker, app framed-mode fixes | Playwright Chromium + WebKit through a real relay process |
| R2 E2E | Noise IK / IKpsk2 module, pairing QR, device registry and revoke UI, request marking in the proxy | cross-runtime vectors; tamper / replay / wrong-key tests; a test that the relay sees only ciphertext; mutation tests |
| R3 product | push through the tunnel worker, PWA manifest on E, Settings section, relay Dockerfile, entry-host build, deploy guide | end-to-end on a deployed relay |
| R4 hardening | independent adversarial review, rate limits, reconnect and resume, real iPhone test | review findings closed |
| R5 device account, phone | signed list on the relay, joining by token and approval, shell switcher, per-computer app state, shared push key | `e2e/relay-account.mjs`; not yet on a deployed relay |
| R6 device account, desktop | reach another computer of the account from the desktop app through the relay (the backend menu, the sidebar's computer row) | `lib/relay/peer-proxy.test.mjs`, `e2e/relay-account.mjs`; menu clicks by hand |
| R7 headless computers | a server joins from `PI_RELAY_JOIN_TOKEN` and waits for approval | `e2e/relay-account.mjs` |

Deployment choice (Hong Kong vs mainland, entry host) is deferred until R3; everything
before that runs on localhost.
