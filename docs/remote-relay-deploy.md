# Deploying the remote relay

How to reach Pi from a phone through your own relay, end to end encrypted.
Design and threat model: [remote-relay.md](remote-relay.md).

## What you need

- **A small server** with a public IP. A Hong Kong lightweight server needs no ICP
  filing; a mainland one needs ICP filing for the domain before HTTPS works. The relay
  only forwards bytes: 1 CPU / 1 GB is plenty.
- **A domain** with two names, for example:
  - `relay.example.com`: the relay (WebSocket over HTTPS);
  - `pi.example.com`: the **entry host** that serves the phone shell (static files).
- **iPhone with iOS 17 or later** (X25519 in WebCrypto), or a current Chrome on Android.

## 1. Run the relay

On the server, with Docker and Docker Compose installed:

```bash
git clone <this repository> pi && cd pi/relay
cat > .env <<EOF
RELAY_DOMAIN=relay.example.com
RELAY_ADMIN_TOKEN=$(openssl rand -hex 32)
EOF
docker compose up -d
```

Point `relay.example.com` (DNS A record) at the server and open ports 80 and 443; Caddy
gets the certificate by itself. Check: `https://relay.example.com/healthz` answers
`{"ok":true,...}`. Keep `RELAY_ADMIN_TOKEN`: the desktop needs it once, to register.

Without Docker: `cd relay && npm ci --omit=dev && RELAY_ADMIN_TOKEN=… PORT=8787 node server.mjs`
behind any TLS reverse proxy (set `RELAY_TRUST_PROXY=1` so rate limits see client addresses).

## 2. Publish the phone shell (the entry host)

Build it on your computer:

```bash
npm run relay:shell        # → relay-shell/dist/
```

Serve `relay-shell/dist/` **at the root** of `https://pi.example.com` (the app's paths
like `/api/…` and `/_next/…` must stay under the shell's service worker). The entry host
serves the code that holds your keys on the phone, so choose by how much you trust it:

| Option | How | Protects against |
|---|---|---|
| **A. Separate static host** (recommended) | Any static hosting with a custom domain at the root: GitHub Pages (custom domain), Cloudflare Pages, an object-storage website. Upload `relay-shell/dist/`. | A compromised relay *server*: it never serves code. |
| **B. Same server, second site** | Add a Caddy site for `pi.example.com` with `root * /srv/pi-shell` and `file_server`, and copy `dist/` there. | A compromised relay *process*, not the whole server. |
| **C. The relay serves it** | Set `RELAY_SHELL_DIR=/srv/pi-shell` on the relay and use the relay's own URL as the entry URL. | Nothing beyond TLS: the relay could serve altered code. Only for trying it out. |

A login gateway (Cloudflare Access and the like) belongs in front of the **entry host
only**. In front of the relay it blocks everything outside the networks it lets through
without a login: the phone's session with the gateway is for the entry host and is not
sent to another host name, and a computer's connection to the relay carries no such
session at all. The relay needs none: every endpoint asks for a secret of its own (the
admin token or a registered key, a paired device key, the join token).

The entry origin must serve **nothing else**: any other page on the same origin (for
example a project site under `user.github.io/…`) could use the phone's stored device key.
Use a dedicated host name at the origin root.

Rebuild and re-upload the shell after updating Pi. The page names `shell.js` by its content
hash, so a CDN's cache lifetime for scripts (Cloudflare: four hours in the browser) does not
hold phones on the old one.

## 3. Connect Pi

On the computer: **Settings › General › Remote relay**

- Relay server: `wss://relay.example.com`
- Phone entry page: `https://pi.example.com`
- Relay admin token: the `RELAY_ADMIN_TOKEN` (used once; Pi deletes it after the relay has
  registered this computer)
- Turn on **Connect to the relay** → "Connected".

The computer must be awake and Pi running (launch at login and "keep in tray" help).

## 4. Pair the phone

An iPhone Home Screen app keeps its own storage, apart from Safari's: a pairing made in
Safari is not there, and the app opens on "This phone is not paired yet". So on iPhone, add
the app first and pair inside it.

**iPhone (Home Screen app):**

1. Open `https://pi.example.com` in Safari, Share → **Add to Home Screen**, and open Pi
   from the home screen: it shows "not paired yet" and a **Pairing link** field.
2. On the computer: Settings › Remote relay › **Show QR code** (valid 5 minutes, one
   phone), then **Copy link** under the code.
3. Paste the link into the field (Universal Clipboard carries it from a Mac), tap
   **Continue**, name the phone, tap **Pair**. Without a shared clipboard: scan the code
   with the camera, and on the page Safari opens tap **Copy pairing link** instead of
   **Pair** (the link pairs one phone, so pairing Safari would use it up).
4. On the computer, **Allow** the request (check the name and the six-digit code).

**Android, or a browser tab:** scan the QR code, name the phone, tap **Pair**, and **Allow**
on the computer. Installing the app afterwards keeps the pairing where the browser shares
its storage with the installed app (Chrome does).

5. For notifications: in Pi on the phone, Settings › General › **Notify this device**, then **Test**.

Remove a lost phone in Settings › Remote relay › Paired phones: it is disconnected at once
and its notifications stop.

## 5. More computers (device group)

One phone can reach several of your computers. All of them use the same relay and entry
page, and the relay must be the version that knows device groups (update `relay/` on the
server and `docker compose up -d --build`; an older relay shows "too old for device
groups" in Settings).

1. On a computer already connected: Settings › Remote relay › **Start a device group**.
   Its paired phones become the group's phones.
2. On the same computer: **Copy join token**.
3. On another computer: Settings › Remote relay, paste the token under **Join token from
   another computer**, name the computer, **Join**. It needs no relay address and no admin
   token: the join token carries the address. It shows "Waiting to join".
4. Back on the first computer: **Allow** the request. Allow only your own computers: a
   computer in the group has the same access as the others, including their phones.
5. On the phone, tap the status button in the corner: the menu lists the computers.
   Tapping one opens it. Drafts and the last open session are kept per computer; theme
   and language follow the phone.

6. The sidebar now lists the projects and sessions of every computer of the group, on
   the phone and in the desktop app. A project of another computer shows that computer's
   name. Opening one of its sessions shows that computer: the desktop app swaps its
   window without a restart, the phone switches computers. The computer's name at the
   top of the desktop sidebar still opens the menu of computers, and **This computer**
   brings this one back. The other computer has to be running Pi, and every computer
   needs a version with this list (0.9.9 or later).
7. Optional, for the whole group: under the list of computers, **Shared models** makes
   every computer use one set of API keys, custom models, enabled models and default
   model. Turn it on on any computer, in its own window; after that, change models on
   whichever computer is at hand. Subscription sign-ins stay on the computer that
   signed in, and the others borrow them while it is online, so sign in on a computer
   that is usually on, or on each computer that should work alone.

A server without a window (Docker, a remote host) cannot paste a token. Start it with
the token in its environment instead, then allow it on a computer of the group as in
step 4:

```
PI_RELAY_JOIN_TOKEN=pij1_…        # from "Copy join token"
PI_RELAY_COMPUTER_NAME=Build server   # optional; the host name otherwise
```

The token is only read while the server is not in a group; once it has joined it can be
removed from the environment.

Removing a computer (**Remove** next to it, on another computer of the group) cuts it off
at once and replaces the join token. Removing a phone on any computer removes it from
all of them. For notifications from a computer, open it on the phone once.

Treat the join token like a password until every computer has joined; it admits nobody
without the **Allow** click, but it lets a stranger ask.

## Security notes

- The relay sees which desktop is connected, how many bytes flow and when, never content.
- With a device group the relay also stores the list of computers and phones (names and
  public keys). It can take entries off (cutting them off) but cannot add any: additions
  are signed by a computer already in the group, and every computer checks that.
- Phones are authenticated by their own keys (Noise IK); the relay admin token only lets a
  desktop register.
- Every computer of a group has the same owner-level access to the others, through the
  same encrypted sessions a phone uses. The port a computer opens to show another one
  listens on 127.0.0.1 only.
- A paired phone has owner-level access (terminals, sessions), like the computer's own
  window. It cannot change the relay, pair phones, unlock chats, or open windows on the computer.
- Where the browser cannot keep a non-extractable key in storage, the shell keeps the
  device key as raw bytes in IndexedDB (see `canKeepCryptoKeys` in `relay-shell/shell.ts`).

## Troubleshooting

| Phone shows | Meaning |
|---|---|
| Offline · computer offline | Pi on the computer is not connected to the relay (asleep, quit, or the relay URL is wrong). |
| This phone is no longer paired | It was removed on the computer; pair again. |
| Pairing failed / expired | Show a new QR code; each one works once for 5 minutes. |
| The page opens, but it is offline everywhere except on some networks | A login gateway is in front of the relay; see section 2. |

| Settings shows | Meaning |
|---|---|
| Not connected: unknown desktop: registration needs the relay admin token | Enter the admin token and turn the switch off and on. |
| Not connected: key mismatch | This relay knows another key for this computer's id; reset the relay's `agents.json`. |
