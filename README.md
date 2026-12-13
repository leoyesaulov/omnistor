# Omnistor

A small private file-storage and transfer service for a handful of invited
people, reachable from anywhere at **https://cloud.omniserv.me**, with no
ports forwarded and no password database of its own. From inside the house it
is also reachable directly at **https://lan.omniserv.me**, which skips the
round trip to the Cloudflare edge and uploads at local-link speed.

One shared space everyone can browse, plus a private home folder per person.
Folders, drag-and-drop upload, search/sort/filter, and public expiring share
links. Authentication is delegated to Cloudflare Access (one-time email PIN);
the server independently verifies the signed assertion rather than trusting a
header. Everything runs in three containers; the bytes live on a host
directory so the data outlives any image.

This is a personal service for a few friends, not a product. It is built
carefully, but it has no multi-tenancy story, no HA, no object storage, and no
thumbnails, previews or zip-folder downloads.

- **Runtime** Node 26 (runs TypeScript directly — there is no server build
  step), Hono, `node:sqlite`, `jose`
- **UI** Preact, bundled by esbuild — the only thing that gets built
- **Ingress** two of them: a `cloudflared` Tunnel container for anywhere, and a
  Caddy container for the LAN. The app itself still publishes no port at all.

---

## Architecture

```
            friends' browsers                    browsers in the house
                   │ https://cloud.omniserv.me            │ https://lan.omniserv.me
                   ▼                                      │  (router-local DNS -> 192.168.1.x)
        ┌──────────────────────────────────────┐           │
        │  Cloudflare edge                     │           │
        │  ├─ Access app  cloud.omniserv.me/*  │  Allow: explicit email list (One-time PIN)
        │  └─ Access app  cloud.omniserv.me/s/*│  Bypass: Everyone  ← public share links
        └──────────────────┬───────────────────┘           │
                           │ signed JWT in                 │ __Host- session cookie
                           │ Cf-Access-Jwt-Assertion       │
┌──────────────────────────┼───────────────────────────────┼─ docker compose ──┐
│                          ▼                               ▼                   │
│   ┌─────────────────────────────┐   ┌──────────────────────────────┐         │
│   │ cloudflared (official img)  │   │ lan-proxy: Caddy + CF DNS    │         │
│   │ TUNNEL_TOKEN from .env      │   │ TLS via ACME DNS-01          │         │
│   │ no published ports          │   │ binds LAN_BIND_IP:443 ONLY   │         │
│   └──────────────┬──────────────┘   └──────────────┬───────────────┘         │
│                  │   docker network "omnistor"     │                         │
│                  └────────────────┬────────────────┘                         │
│                                   ▼                                          │
│                     ┌──────────────────────────────┐                         │
│                     │ app: Node 26 + Hono          │  (publishes NO port;    │
│                     │ read_only rootfs, caps=none  │   both proxies reach it │
│                     │ ├─ /api/*  authenticated     │   over the bridge only) │
│                     │ ├─ /s/*    public, token     │                         │
│                     │ ├─ /lan/*  enrollment handoff│                         │
│                     │ └─ /       Preact SPA        │                         │
│                     └──────────────┬───────────────┘                         │
└────────────────────────────────────┼─────────────────────────────────────────┘
                                     ▼ bind mount
                      /storage/omnistor  (host, owned by omni)
                        blobs/<ab>/<cd>/<sha256>   content-addressed bytes
                        tmp/<uploadId>.part        chunk staging
                        omnistor.db                SQLite (node:sqlite)
```

**Two ingresses, and neither is trusted for identity.** The app decides who you
are from a credential it verifies itself — an Access JWT, or a session cookie
whose hash it holds in SQLite — never from which proxy forwarded the request.
There is no "this came from the LAN" header, because there could not be an
honest one: `cloudflared` would forward whatever a remote client chose to send.
Each proxy also strips the headers only the *other* one is allowed to set.

The app container publishes **no host port**. It is not reachable from the
host, the LAN or the internet — only `cloudflared` and `lan-proxy` can talk to
it, over the private Docker network. That is strictly stronger than binding
`127.0.0.1`, because it removes even local-process access.

`lan-proxy` is the one container with a published port, and it binds a single
host address (`LAN_BIND_IP`) rather than `0.0.0.0`, so a VPN or second NIC
appearing later cannot silently become an ingress. `make verify` asserts both
halves of that.

### Why uploads are chunked

Tunnel traffic crosses the Cloudflare edge, which caps a single request body
at 100 MB on the Free and Pro plans. A plain `multipart/form-data` upload dies
at 100 MB, so the client splits every file into 32 MiB chunks and `PUT`s them
individually. That is the upload path, not a workaround — and it gets
resumability and parallelism for free. Downloads have no such cap and stream
normally with HTTP Range.

The chunk size is bounded from *below* by throughput, not just from above by
Cloudflare: the per-IP limiter allows 20 requests/s, so 16 MiB chunks capped a
single client at roughly 335 MB/s — right on top of a 2.5 GbE link, with no
margin. 32 MiB doubles the headroom. It is bounded from above by memory as
well as by the edge: the server buffers one whole chunk per in-flight chunk,
so `CHUNK_SIZE x 6` has to fit the app container's `mem_limit`.

---

## Setup from scratch

Prerequisites: Docker with Compose v2, a Cloudflare account with Zero Trust
enabled, and `omniserv.me` on Cloudflare DNS.

### 1. Configure

```bash
cp .env.example .env
chmod 600 .env
```

Leave `CF_ACCESS_AUD` and `TUNNEL_TOKEN` blank for now; steps 3 and 4 produce
them. Every variable is commented in `.env.example`, including which ones are
secrets. Its first section (`HOST_DATA_DIR`, `COMPOSE_PROFILES`, …) describes
the host; the example values are this deployment's — see
[Deploying to another environment](#deploying-to-another-environment) when
they are not yours.

### 2. Create the data directory

```bash
make init-storage
```

This creates `/storage/omnistor` with mode `0750`, writes the
`.omnistor-volume` mount sentinel, and **verifies the directory landed on the
storage partition rather than on `/`** — aborting loudly if not. It touches
nothing else under `/storage`, needs no `sudo`, and is safe to re-run.

No `chown` is required: the directory stays owned by `omni` (uid 1000), which
is exactly what container uid 0 maps to under rootless Docker (see
[Security model](#security-model)).

### 3. Create the tunnel — *you must do this in the dashboard*

1. **Zero Trust → Networks → Tunnels → Create a tunnel**, connector type
   **Cloudflared**. Name it `omnistor`.
2. On the install screen, copy the long token out of the displayed command
   (the part after `--token`) and paste it into `.env` as `TUNNEL_TOKEN`.
   Do not run the install command — the connector runs in a container here.
3. Still in the tunnel, add a **Public hostname**:
   - Subdomain `cloud`, Domain `omniserv.me`
   - Service **HTTP**, URL `app:8787`

   `app` is the Compose service name, resolved over the private Docker
   network. Cloudflare creates the `cloud.omniserv.me` DNS record for you.

Using a *remotely-managed* tunnel keeps the stack fully containerized: no
`cloudflared` binary and no `cert.pem` on the host.

### 4. Create the two Access applications — *also yours to do*

**Zero Trust → Access → Applications → Add an application → Self-hosted.**
You need **two** apps on the same hostname.

**(a) The gated app — everything.**

- Application domain: `cloud.omniserv.me` (no path)
- Identity provider: **One-time PIN**. It works with any email address and
  requires nothing installed on your friends' side.
- Policy: **Allow**, selector **Emails**, include every address that should
  have an account.
- Session duration: 24 h is a reasonable starting point.
- After saving, open the app → **Overview** → copy the **Application
  Audience (AUD) Tag** into `.env` as `CF_ACCESS_AUD`.

Also put the same addresses into `ALLOWED_EMAILS` in `.env`. The duplication
is deliberate: see [Security model](#security-model).

**(b) The bypass app — public share links.**

- Application domain: `cloud.omniserv.me`, **path** `s/*`
- Policy: **Bypass**, selector **Everyone**

Without this, a share link would bounce the recipient into an Access login
they cannot pass, which defeats the point of a share link. Access matches the
most specific destination and evaluates Bypass first, so `/s/*` is public
while everything else stays gated. This app needs no AUD — the app's own
`/s/*` routes are mounted before the auth middleware and authorize on the
share token alone.

> If path-scoped Access ever misbehaves, the fallback is to serve shares from
> a separate hostname (`share.omniserv.me`) through the same tunnel with no
> Access application in front of it.

Finally, set `CF_ACCESS_TEAM_DOMAIN` in `.env` to your team domain
(`<team>.cloudflareaccess.com`) — it is the host you get redirected to when
logging in.

### 5. Set up the fast LAN path — *mostly on your router*

Optional. Drop `lan` from `COMPOSE_PROFILES` (so `COMPOSE_PROFILES=tunnel`),
leave `LAN_HOSTNAME` empty in `.env`, and skip this; everything then goes
through the tunnel as before. Both, not just one: `make env-check` refuses a
`LAN_HOSTNAME` without the `lan` profile, because the app would advertise a
LAN path nothing serves. Worth doing if you upload from inside the
house: the LAN link here is 2.5 GbE, against a residential uplink.

**(a) DNS — the part that surprises people.** `lan.omniserv.me` must resolve to
the server's LAN address *for clients in the house*. A public A record pointing
at a private address does **not** reliably work: most home routers strip
RFC1918 answers out of public zones as DNS rebinding protection — which is
exactly what happens here. (Addresses below are placeholders; substitute your
own subnet, router and server addresses.)

```
$ dig +short @1.1.1.1     192-168-1-50.nip.io    # 192.168.1.50
$ dig +short @192.168.1.1 192-168-1-50.nip.io    # (nothing - stripped)
```

Locally-defined names are not filtered, though, which is the way in:

```
$ dig +short @192.168.1.1 myserver               # 192.168.1.50  (not stripped)
```

(`myserver` being whatever name the router already knows the box by — its DHCP
hostname.)

So add a **static DNS / local host entry** on the router mapping
`lan.omniserv.me` to the server's address, give the server a static lease, and
confirm from a phone on wifi — not from the server itself:

```
dig +short @192.168.1.1 lan.omniserv.me            # must print the LAN IP
```

If your router cannot do host entries but *can* set the DHCP-advertised DNS
server, run a small resolver (dnsmasq, AdGuard Home) on the server and point
DHCP at it. Per-device `hosts` files are a last resort — phones do not have one.

**(b) A certificate.** The hostname resolves to a private address, so no CA can
reach it for an HTTP-01 challenge; the cert is issued over **DNS-01** instead.
Create a Cloudflare API token (**My Profile → API Tokens → Create Token → Edit
zone DNS**), scope it to `Zone:DNS:Edit` on `omniserv.me` **only**, and put it
in `.env` as `CF_DNS_API_TOKEN`. Caddy handles issuance and renewal; the certs
live in the `omnistor_caddy_data` named volume, which must survive
`docker compose down` or you will re-issue and hit rate limits.

Plain HTTP is not an option here, for three concrete reasons: `__Host-` cookies
require `Secure`, `navigator.clipboard` needs a secure context (`http://` to a
LAN IP is not one — only `localhost` is), and housemates share a wifi segment.

**(c) Port 443 under rootless Docker.** RootlessKit cannot publish a privileged
port. Once, on the host:

```bash
echo 'net.ipv4.ip_unprivileged_port_start=443' | sudo tee /etc/sysctl.d/50-omnistor.conf
sudo sysctl --system
```

Or skip it: set `LAN_HTTPS_PORT=8443` / `LAN_HTTP_PORT=8080` and use
`https://lan.omniserv.me:8443`. Cookies are not port-scoped, so nothing about
the session design changes — but you must then **also** set
`LAN_BASE_URL=https://lan.omniserv.me:8443` explicitly, because that value is
what the CSRF origin allowlist is built from and a browser includes the port
in its `Origin` header. Omit it and every upload or rename returns 403.

**(d) Enrol each device.** Open `https://cloud.omniserv.me`, go to **Fast local
access**, and press **Enable on this device**. One click per device, per
person; each housemate does it for themselves and stays their own account.

No Access application is needed for `lan.omniserv.me` — Cloudflare is not in
that path at all. Share links still point at `cloud.omniserv.me`, which is
correct: a share link is for someone else. Opening one *on* the LAN works too,
because `/s/*` is mounted ahead of the auth middleware and authorizes on the
token alone.

### 6. Start it

```bash
make up        # docker compose up -d --build
make verify    # the isolation checks below
make logs
```

Then open https://cloud.omniserv.me. You should get a one-time-PIN prompt.

### Make targets

| Target | What it does |
|---|---|
| `make env-render` | merge `.env` (non-empty values) over the environment into `.env.compose` / `.env.app` (run by every stack target) |
| `make env-check` | check the rendered config is complete for the profiles in `COMPOSE_PROFILES` (run by `up`, `restart`, `rebuild`) |
| `make env-clean` | delete the rendered files (they hold secrets) |
| `make init-storage` | create `HOST_DATA_DIR` (here `/storage/omnistor`) + sentinel, verify the partition (and its UUID, if `EXPECTED_STORAGE_UUID` is set) |
| `make up` / `make down` | start (building if needed) / stop the stack |
| `make logs` / `make ps` | follow logs / show status and published ports (expected: none) |
| `make rebuild` | `--no-cache --pull` rebuild and recreate |
| `make verify` | run every isolation check |
| `make lan-check` | re-check just the LAN ingress (DNS, TLS, app still unreachable) |
| `make test` / `make typecheck` / `make build-web` | host-side dev loop |

### Deploying to another environment

Nothing host-specific lives in `docker-compose.yml` or the scripts. Every
`make` target first renders the configuration (`deploy/env.sh`). For each key
in `deploy/env.keys`, a **non-empty** value in `.env` wins; otherwise the value
comes from the environment of whoever runs `make`, which on a deploy is the
GitHub runner. The result is `.env.compose`, which Compose interpolates from
(always through `deploy/compose.sh`, which strips the same keys from the shell
so they cannot outrank it), and `.env.app`, the app's `env_file`. Both are
mode 0600 and gitignored. `.env.app` holds only the app's own keys, so the
tunnel and DNS tokens never enter the app container. Keys missing from
`deploy/env.keys` are never passed on; `DEV_BYPASS_EMAIL` is deliberately one
of them. The host-specific keys, with this deployment's values as the
examples:

| Key | Meaning | Default |
|---|---|---|
| `HOST_DATA_DIR` | host directory bind-mounted at `/data`; a subdirectory, never a partition root | **required** |
| `STORAGE_ROOT` | the partition it must sit on; checked to be a real mount, never mounted itself | parent of `HOST_DATA_DIR` |
| `EXPECTED_STORAGE_UUID` | filesystem UUID `STORAGE_ROOT` must have | blank = no check |
| `STORAGE_NEIGHBOUR` | other data on the partition that `make verify` proves untouched (checks 8–9) | blank = skip those checks |
| `APP_USER` | container `uid:gid`; `0:0` under rootless Docker, e.g. `1000:1000` under rootful (see [below](#why-the-app-runs-as-container-uid-0)) | `0:0` |
| `APP_MEM_LIMIT` | app container memory ceiling; must fit `CHUNK_SIZE x 6` | `1g` |
| `COMPOSE_PROFILES` | which ingresses run: `tunnel`, `lan`, or `tunnel,lan` | none (app only) |
| `STORAGE_QUOTA_BYTES` | cap on total bytes stored across all users (logical, like `PER_USER_QUOTA_BYTES`) | blank = unlimited |

`tunnel` needs `TUNNEL_TOKEN`; `lan` needs `LAN_HOSTNAME`, `LAN_BIND_IP` and
`CF_DNS_API_TOKEN`, and without `lan` `LAN_HOSTNAME` must be empty. Compose
cannot enforce per-profile requirements itself, so `make env-check` does —
start the stack through `make`, not bare `docker compose up`.

First run on a new host:

```bash
cp .env.example .env && chmod 600 .env   # set the host section, then the rest
make env-check                           # fix whatever it reports
make init-storage                        # prints the partition's UUID — pin it in .env
make up
make verify
```

On **rootful** Docker, set `APP_USER=1000:1000` and, after `make
init-storage`, `sudo chown 1000:1000` the data directory. After removing a
profile from `COMPOSE_PROFILES`, run `make down && make up` so its container
does not keep running (`make down` stops every profile's services).

### Deploying from GitHub

`.github/workflows/deploy.yml` deploys `master` on every push (and on demand
from the Actions tab), through a **self-hosted runner on the server itself**.
The app publishes no port, so nothing on the internet has to reach in.
The job renders the config, runs `make env-check`, `make up` (which waits for
the healthcheck) and `make verify`, and finally deletes the rendered files.

**The repository is public, so these settings are not optional.** A
self-hosted runner executes whatever a workflow tells it to, and a fork's pull
request can bring its own workflow file:

1. *Settings → Actions → General → Fork pull request workflows from outside
   collaborators*: **Require approval for all outside collaborators**.
2. *Settings → Environments → New environment* `production`. Under
   *Deployment branches and tags*, allow **`master` only**. Create every secret
   and variable below **in this environment**, not at repository level, so
   no other branch or workflow can read them.
3. Install the runner (*Settings → Actions → Runners → New self-hosted
   runner*) as the **same unprivileged user that owns `HOST_DATA_DIR`**,
   never as root, with the extra label **`omnistor`**, and install it as a
   service (`sudo ./svc.sh install <user>`). Under rootless Docker the
   service also needs the user's Docker socket. Add it to the runner's own
   `.env` file (in the runner's install directory, unrelated to this repo's):
   `DOCKER_HOST=unix:///run/user/<uid>/docker.sock`. The host also needs
   `make`, `node` (for `make verify`) and `dig`/`curl` (for the LAN checks).

Every key in `deploy/env.keys` is mapped in the workflow from the GitHub
secret or variable of the same name (`test/deploy-env.test.ts` fails if the
two drift apart). Anything left unset arrives empty, which counts as not set,
so the default applies. To override a value on this host only, put it in
`~/.config/omnistor/override.env` (or point the `OMNISTOR_OVERRIDE_FILE`
variable elsewhere). The override must live outside the checkout, because
`actions/checkout` deletes untracked files there.

**Secrets** (environment `production` → *Secrets*):

| Name | Needed |
|---|---|
| `CF_ACCESS_AUD` | always |
| `TUNNEL_TOKEN` | with the `tunnel` profile |
| `CF_DNS_API_TOKEN` | with the `lan` profile |

**Variables** (environment `production` → *Variables*); this deployment's
values are in `.env.example`:

| Name | Needed |
|---|---|
| `CF_ACCESS_TEAM_DOMAIN`, `ALLOWED_EMAILS`, `PUBLIC_BASE_URL`, `HOST_DATA_DIR`, `COMPOSE_PROFILES` | always |
| `ADMIN_EMAILS` | recommended |
| `LAN_HOSTNAME`, `LAN_BIND_IP` | with the `lan` profile |
| `LAN_HTTPS_PORT`, `LAN_HTTP_PORT`, `LAN_BASE_URL` | with `lan`, only for non-default ports |
| `EXPECTED_STORAGE_UUID`, `STORAGE_NEIGHBOUR`, `STORAGE_ROOT` | optional host checks |
| `APP_USER`, `APP_MEM_LIMIT` | only if not `0:0` / `1g` |
| `MAX_FILE_SIZE`, `PER_USER_QUOTA_BYTES`, `STORAGE_QUOTA_BYTES`, `MIN_FREE_BYTES`, `CHUNK_SIZE`, `MAX_INFLIGHT_UPLOADS`, `LAN_SESSION_TTL_DAYS` | optional limits |
| `PORT`, `HOST`, `WEB_DIR` | leave unset |
| `OMNISTOR_OVERRIDE_FILE` | optional; default `~/.config/omnistor/override.env` |

`make init-storage` stays a one-time manual step on a new host. Run it from a
checkout with a `.env` (or with the same values exported) before the first
deploy.

---

## Security model

Honest version: the goal is that a mistake costs you files, not your machine,
and that one misclick in a web dashboard is not a breach.

### Identity

Cloudflare Access *authenticates*; it does not authorize. The server
re-derives identity itself from the `Cf-Access-Jwt-Assertion` header:
signature verified against the team JWKS (matching on `kid`, so Cloudflare's
six-weekly key rotation is automatic), `algorithms` pinned to `RS256`, `aud`
matched against our exact AUD tag, `iss` matched against the team domain, and
`exp`/`nbf`/`iat` checked. Cloudflare's own `CF_Authorization` cookie is still
never read: a cookie is attached by the browser on any navigation, whereas the
header is injected by Access itself, and that is exactly what makes the header
trustworthy.

Pinning `aud` is what stops a valid token minted for *a different, less
protected app in the same Zero Trust team* from being replayed here; pinning
`iss` is what ties it to our team. Both are needed.

On top of that there is a server-side `ALLOWED_EMAILS` allowlist, independent
of the Access policy. If the Access policy is ever accidentally widened — to a
whole domain, say — the app still admits only the listed addresses.

#### The second credential: LAN sessions

Cloudflare Access cannot vouch for a request that never crossed the Cloudflare
edge, so the LAN path needs a credential of its own. It is bootstrapped *from*
Access rather than being a parallel way in:

1. Signed in at `cloud.omniserv.me`, you pick **Fast local access → Enable on
   this device**. The server mints a single-use handoff token, good for 120
   seconds, and stores only its SHA-256.
2. The browser navigates to `https://lan.omniserv.me/lan/claim?t=…`. That
   endpoint burns the token — single-use enforced by `WHERE claimed_at IS NULL`
   on the update itself, so two concurrent claims cannot both win — and sets a
   session cookie.
3. The cookie is named `__Host-omnistor_sess`, which makes `Secure`, `Path=/`
   and the *absence* of a `Domain` attribute invariants the browser enforces
   rather than properties of our own correctness. Being host-scoped, it is
   never sent to `cloud.omniserv.me`, so a LAN session cannot be replayed from
   outside the house to bypass an Access policy.

The token that travelled through a URL is never the long-lived credential: the
claim mints a fresh one. Only hashes are stored, so the table is not itself a
credential store, and revocation is a `DELETE`.

Crucially, **`ALLOWED_EMAILS` is re-checked on every cookie request**, not just
at enrollment — the same independence `verifyAccessToken` has. Removing an
address from `.env` and restarting kills that person's LAN sessions too, so the
allowlist remains the one revocation lever that works without touching the
Cloudflare dashboard.

Separate hostnames rather than split-horizon DNS on one name, deliberately:
`cloud.omniserv.me` always resolves to the real edge, so an expired Access
session can still be renewed from home. Pointing one hostname at both would
make re-authentication impossible precisely when you are inside the house.

A LAN-only deployment (`LAN_BASE_URL` set, Access not configured) is refused
outright under `NODE_ENV=production`: enrollment starts from an
Access-authenticated request, so there would be no way to admit a first device.

The local-development bypass (`DEV_BYPASS_EMAIL`) refuses to initialize when
`NODE_ENV=production`, and both the image and `docker-compose.yml` set that,
with `environment:` taking precedence over `env_file:` so a stray line in
`.env` cannot turn it on.

### Serving other people's files

The highest-risk surface on any file host. If `cute-cat.html` with a
`<script>` in it were served as `text/html` from `cloud.omniserv.me`, it would
run with same-origin access to everyone's session. So: every download is
`Content-Disposition: attachment` with `Content-Type:
application/octet-stream`, the stored MIME type is used for list icons only
and never echoed into a response header, `X-Content-Type-Options: nosniff` is
set everywhere, and downloads additionally carry `Content-Security-Policy:
default-src 'none'; sandbox`. Filenames are RFC 5987 encoded with quotes and
newlines stripped, because a filename is otherwise a header-injection
primitive. Dropping previews from v1 means nothing ever needs inline
rendering, so there is no exception to carve out.

### Path traversal

Removed structurally rather than filtered: user-supplied names live in the
database only and never become filesystem paths. Blobs are addressed solely by
SHA-256 validated against `/^[0-9a-f]{64}$/`, and staging files are
`tmp/<validated-uuid>.part`. The filesystem layer never sees a user-controlled
string, so `../` has nowhere to be injected. All SQL uses prepared statements
with bound parameters.

### Containers

- `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`,
  `read_only: true` root filesystem. The only writable paths are the `/data`
  bind mount and a 64 MB `noexec` tmpfs at `/tmp`.
- `mem_limit`, `cpus` and `pids_limit` on both containers, so a runaway in
  this stack cannot take the host down.
- The only host path mounted anywhere is `/storage/omnistor`.
  **The Docker socket is never mounted** — that would be equivalent to
  handing the container the host.
- Multi-stage build: the runtime stage runs `npm ci --omit=dev`, so esbuild
  and TypeScript are absent from the shipped image. Both base images are
  pinned by digest.
- `.dockerignore` excludes `.env`, `.git` and `node_modules`, so secrets and
  history cannot be baked into a layer.
- `cloudflared` gets exactly one environment variable (`TUNNEL_TOKEN`) rather
  than the whole `.env`, and mounts nothing.
- Logs go to the `json-file` driver with `max-size`/`max-file`, so they cannot
  fill the disk. They record email + action + node id, never tokens or JWTs.

### Why the app runs as container uid 0

Counterintuitive, and load-bearing. Docker on this host runs **rootless**, so
the user namespace maps:

```
container uid 0     ->  host uid 1000 (omni)   ← an ordinary unprivileged account
container uid 1000  ->  host uid 100999        ← a subuid no host account owns
```

Container uid 0 is therefore *not* host root. If the app instead ran as
container uid 1000, everything under `/storage/omnistor` would be owned by
host uid `100999` and **you could not read your own files without sudo**. So
the app runs as container uid 0 and is stripped of everything that could
matter anyway: no capabilities, no privilege escalation, read-only rootfs. The
result is a process with no host privileges that can write exactly one
directory.

If you ever redeploy this on **rootful** Docker, set `APP_USER=1000:1000` in
`.env` and `chown 1000:1000 /storage/omnistor` (your `HOST_DATA_DIR`) — under
rootful Docker container uid 0 *is* host root, and `make verify` fails on it.
There is deliberately no `USER` line in the Dockerfile — the uid is a property
of the deployment, not the image.

### Storage isolation

`/storage` is a dedicated 256 GB partition that also holds `sanos/`, which
must stay untouched. The isolation is **structural, not a permission check**:

```
/storage/                       ← partition root, NEVER mounted into any container
├── lost+found/                 ← invisible to the container
├── sanos/                      ← invisible to the container  ★ untouched
└── omnistor/   ──bind──▶ /data   ← the only host path any container can see
```

Worth spelling out why this matters: `/storage/sanos` is mode `0770` owned
`1001:1000` — group `omni`, group-writable — and the app container runs as
host uid 1000 (`omni`). So if `/storage` were ever mounted wholesale, the
container *could* write to `sanos/`. It is not mounted. Only
`/storage/omnistor` is, so everything else on the partition is outside the
container's filesystem namespace entirely and no code path, bug or traversal
attempt can reach it. `make verify` asserts, against the resolved compose
config, that `HOST_DATA_DIR` is bound exactly once, that nothing else under
`STORAGE_ROOT` is bound, and that the bare `STORAGE_ROOT` never is.

### The mount sentinel

`/etc/fstab` mounts `/storage` with `nofail`, so a failed mount leaves
`/storage` as an empty directory on the 52 GB root partition. Docker would
cheerfully create `/storage/omnistor` there and start writing — silently
splitting the data set and filling `/`. Two cheap guards:

- the bind mount uses the long syntax with `bind: { create_host_path: false }`,
  so Compose **refuses to start** rather than inventing the directory;
- `/data/.omnistor-volume` records the filesystem's device id as a
  `device=<n>` line and is checked at startup (`REQUIRE_VOLUME_SENTINEL=1`);
  the app exits loudly on a mismatch or a missing marker.

To drill it: `mv /storage/omnistor/.omnistor-volume{,.bak}`, confirm the app
refuses to start, then move it back.

### Share links

Tokens are 32 random bytes (256 bits) base64url-encoded and looked up by
primary key, so there is no string-comparison timing signal. Expiry and
`max_downloads` are checked and the counter incremented inside one
transaction, so concurrent requests cannot overshoot a one-download limit.
`/s/*` responses are `Cache-Control: private, no-store`, because otherwise
Cloudflare's cache could keep serving a file after the share expired or was
revoked. There is per-IP rate limiting on `/s/*` keyed on `CF-Connecting-IP`
to blunt token enumeration and abuse of the link as a free CDN. Revoking a
share or deleting the file kills the link instantly.

**Download counting, precisely** — because it would otherwise be surprising:

- A `HEAD` request does **not** consume a download. Browsers and chat clients
  (Slack, WhatsApp, iMessage) probe links for previews; if those probes burned
  the count, a `max_downloads: 1` link would often be dead before the human
  clicked it.
- A ranged `GET` counts **once**, at the start of the request, regardless of
  how many ranges it asks for or whether it completes. A download resumed
  after a network drop therefore counts again — a resumable multi-part
  download client can consume several. If that matters, do not set
  `max_downloads: 1` on a large file; use a short expiry instead.
- The counter is "requests served", not "complete transfers". A cancelled
  download still counts.

### Accepted tradeoffs, stated plainly

The app container has outbound internet access, which it needs to fetch the
Access JWKS. A fully egress-locked app network would mean proxying JWKS
through another container for little real gain, so it is not done here. If you
later want it, the hook is an `internal: true` network plus a tiny egress
proxy. Until then: a compromise of the app process could phone home. That is
the honest state of it.

`lan-proxy` is a **self-built image**, which is the one place the
"pinned upstream images only" rule is relaxed. The ACME DNS-01 challenge needs
the `caddy-dns/cloudflare` provider, which is not in the official Caddy image,
and DNS-01 is not optional: the LAN hostname resolves to a private address no
CA can ever reach for HTTP-01. Both build stages are pinned by digest and the
plugin by module version, and the build fails if the provider is missing from
`caddy list-modules`. Bounded, but not zero.

`lan-proxy` also keeps **one capability**, `NET_BIND_SERVICE`, because
`cap_drop: [ALL]` otherwise prevents binding 443 inside its own network
namespace. And because Docker here is rootless, publishing 443 at all needs a
host sysctl (below). Using `8443` avoids both, at the cost of a port in the URL.

The LAN path trades a little revocation latency for working offline: a session
is checked against SQLite with no network call, so the LAN address keeps
working when the internet is down. The flip side is that a device stays
enrolled until it is revoked or expires.

---

## Backups

`/storage/omnistor` is the whole state — content-addressed blobs plus one
SQLite database. There is no backup built in; nothing here replicates
anything. `restart: unless-stopped` protects against a crash, not against a
dead disk or a `rm -rf`.

The database must be copied consistently, not with `cp` while it is running.
With the stack up:

```bash
# consistent DB snapshot (SQLite handles the WAL correctly)
docker compose exec -T app node -e "
  const {DatabaseSync}=require('node:sqlite');
  new DatabaseSync('/data/omnistor.db').exec(\"VACUUM INTO '/data/backup.db'\")"

# then sync blobs + that snapshot somewhere else
rsync -a --delete /storage/omnistor/blobs/ /mnt/backup/omnistor/blobs/
rsync -a /storage/omnistor/backup.db      /mnt/backup/omnistor/
rm /storage/omnistor/backup.db
```

Notes:

- Blobs are immutable and named by content hash, so `rsync` of `blobs/` is
  cheap and incremental, and a blob copied once never needs copying again.
- Skip `tmp/` — it is abandoned chunk staging and is swept automatically.
- The database alone is useless without the blobs, and the blobs alone have no
  filenames or folder structure. Back up both or neither.
- Restoring: `make down`, restore the tree, restore `backup.db` as
  `omnistor.db`, re-run `make init-storage` (it rewrites the sentinel for the
  new filesystem's device id), `make up`.

---

## Verification

`make verify` runs the isolation checks and prints pass/fail per item:

1. the resolved compose config binds `HOST_DATA_DIR` (`/storage/omnistor`)
   exactly once, at `/data`, nothing else under `STORAGE_ROOT`, and never the
   bare `STORAGE_ROOT` (`/storage`); the Docker socket appears nowhere
2. against the **resolved** compose config (not its text, so no default or
   interpolation can hide a binding): no service except `lan-proxy` publishes
   a port, every `lan-proxy` port binds a specific `host_ip`, and `lan-proxy`
   receives only the two environment values it needs. Without the `lan`
   profile, nothing publishes a port at all — including a leftover
   `lan-proxy` container from before the profile was dropped
3. `curl http://127.0.0.1:8787/healthz` and
   `curl http://$LAN_BIND_IP:8787/healthz` from the host both **fail** — the
   app is reachable from neither — while `/healthz` answers from inside the
   container; `lan-proxy` does not answer on loopback; and
   `curl https://lan.omniserv.me/healthz` succeeds **without `-k`**, which is
   what catches a failed DNS-01 renewal before a browser does
4. the container runs as `APP_USER`'s uid (here 0) while `/storage/omnistor`
   is owned by what that uid maps to — here host uid 1000 under rootless
   Docker; uid 0 under rootful Docker fails outright
5. `touch /` inside the container fails (read-only rootfs)
6. `touch /data/...` succeeds
7. `ls /storage` (`STORAGE_ROOT`) inside the container fails
8. nothing named `sanos` (`STORAGE_NEIGHBOUR`'s name) appears under `/data`
9. `du -sb /storage/sanos` is byte-identical before and after the run
   (8 and 9 are skipped when `STORAGE_NEIGHBOUR` is blank)

Worth doing by hand once, too:

- Upload a 300 MB file (`head -c 300M /dev/urandom > /tmp/big.bin`) through
  `cloud.omniserv.me` — it proves the 100 MB edge cap is actually defeated.
  Kill the tab mid-upload and confirm the queue resumes rather than restarting.
- `curl -I https://cloud.omniserv.me/api/me` from a logged-out context should
  return the Access login page, not `200`.
- Fetch a share URL from a machine with no Access session: it should download.
  After expiry: `410`.
- Upload an HTML file containing a `<script>`, open its download URL in a
  browser, and confirm it downloads as an attachment rather than rendering.

---

## Troubleshooting

**`make up` fails with `no such file or directory` on the bind mount**
`/storage/omnistor` does not exist. That is `create_host_path: false` doing
its job rather than inventing the directory on the wrong filesystem. Run
`make init-storage`.

**`init-storage` aborts with "same filesystem as /"**
The storage partition is not mounted — and because fstab uses `nofail`, that
failed silently at boot. `sudo mount /storage`, check `dmesg` and
`findmnt /storage`, then re-run.

**The app exits immediately with a sentinel error**
`/data/.omnistor-volume` is missing or records a different device id than the
filesystem actually mounted — which is exactly the condition it exists to
catch. Confirm `findmnt /storage` shows the expected partition, then re-run
`make init-storage`. (If the error says "no device= line", the sentinel was
written by an older `init-storage` as a bare number; re-running it rewrites
the file in the format the app reads.)

**`cloudflared` logs `failed to connect to the edge` / token errors**
`TUNNEL_TOKEN` is wrong, truncated, or belongs to a deleted tunnel. Copy it
again from the dashboard (just the `--token` value), `make down && make up`.
If you suspect it leaked, delete the tunnel and create a new one — it is a
bearer credential for the hostname.

**Cloudflare shows error 502 / 1033**
The tunnel is connected but cannot reach the origin. Check the public
hostname's service URL is exactly `http://app:8787` (service name, not
`localhost`), that both containers are on the `omnistor` network, and that
`docker compose ps` shows `app` healthy. `PORT` in `.env` and the dashboard
service URL must agree.

**Every request 401s even though Access let you in**
`CF_ACCESS_AUD` is from the wrong application, or `CF_ACCESS_TEAM_DOMAIN` has
a typo or a scheme in it (it must be a bare host). Check `docker compose logs
app` for the rejection reason.

**Access lets you in but the app says you are not allowed**
`ALLOWED_EMAILS` and the Access policy disagree. That is the second,
deliberately independent gate. Add the address to `.env` and
`docker compose up -d`.

**A share link asks the recipient to log in**
The `/s/*` Bypass application is missing, or it is less specific than the
gated one. Re-check step 4(b): the domain must be `cloud.omniserv.me` with
path `s/*` and policy Bypass/Everyone.

**Uploads fail at exactly 100 MB through `cloud.omniserv.me`**
Something is sending the file in one request — `CHUNK_SIZE` was raised above
the edge cap, or the SPA bundle is stale. Put `CHUNK_SIZE` back to 32 MiB and
`make rebuild`. Note this affects the tunnel only; the LAN path has no such
cap, so "works locally, fails remotely" is the signature.

**Uploads fail on the LAN but work through the tunnel**
`CHUNK_SIZE` is above the Caddyfile's `request_body max_size`, so the proxy
rejects each chunk before the app sees it. Keep `max_size` above `CHUNK_SIZE`.

**`https://lan.omniserv.me` does not resolve, or the certificate is untrusted**
Run `make lan-check`. If DNS is the problem, the router's static entry is
missing or its firmware update dropped it — see step 5(a), and remember to
test from a phone, since the server itself may answer from its own `hosts`.
If DNS is fine but TLS is not, the DNS-01 token is wrong or expired: check
`docker compose logs lan-proxy` for the ACME failure.

**"This device is not set up for local access yet"**
Expected on a browser that has never enrolled, or one whose session was
revoked or expired. Open `cloud.omniserv.me` and enable it again. The same
message appears if the account was removed from `ALLOWED_EMAILS`, which is
deliberate: the allowlist is re-checked on every request.

**Uploads rejected with a disk-space error**
Free space on the filesystem holding `HOST_DATA_DIR` (here `/storage`) fell
below `MIN_FREE_BYTES`, counting space reserved by uploads already in flight —
or, if set, the total stored would exceed `STORAGE_QUOTA_BYTES`. The free-space
guard exists so a full partition cannot wedge the other services living on it.
Delete something, or change the limit deliberately.

**`docker build` or `make up` fails with `failed to add the host (vethXXXX)
<=> sandbox (vethYYYY) pair interfaces: operation not supported`**
Nothing to do with this project: the host kernel cannot create veth pairs, so
Docker cannot attach anything to a bridge network. On a rolling-release distro
this usually means the kernel was upgraded but not rebooted into — the running
kernel's modules are gone. Check:

```bash
uname -r; ls /lib/modules      # do these agree?
sudo modprobe veth
```

If `uname -r` is not among the installed module trees, reboot. Containers can
still run with `--network none` or `--network host` in the meantime, which is
why this can look like a Compose problem rather than a host one.

**Writing a file inside the container fails**
Expected: the root filesystem is read-only. Only `/data` and `/tmp` are
writable, by design.
