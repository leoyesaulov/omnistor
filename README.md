# Omnistor

A small private file-storage and transfer service for a handful of invited
people, reachable from anywhere at **https://cloud.omniserv.me**, with no
ports forwarded and no password database of its own.

One shared space everyone can browse, plus a private home folder per person.
Folders, drag-and-drop upload, search/sort/filter, and public expiring share
links. Authentication is delegated to Cloudflare Access (one-time email PIN);
the server independently verifies the signed assertion rather than trusting a
header. Everything runs in two containers; the bytes live on a host directory
so the data outlives any image.

This is a personal service for a few friends, not a product. It is built
carefully, but it has no multi-tenancy story, no HA, no object storage, and no
thumbnails, previews or zip-folder downloads.

- **Runtime** Node 26 (runs TypeScript directly — there is no server build
  step), Hono, `node:sqlite`, `jose`
- **UI** Preact, bundled by esbuild — the only thing that gets built
- **Ingress** a `cloudflared` Tunnel container; the app publishes no port at all

---

## Architecture

```
            friends' browsers
                   │ https://cloud.omniserv.me
                   ▼
        ┌──────────────────────────────────────┐
        │  Cloudflare edge                     │
        │  ├─ Access app  cloud.omniserv.me/*  │  Allow: explicit email list (One-time PIN)
        │  └─ Access app  cloud.omniserv.me/s/*│  Bypass: Everyone  ← public share links
        └──────────────────┬───────────────────┘
                           │ signed JWT in Cf-Access-Jwt-Assertion
┌──────────────────────────┼────────────────────────────────── docker compose ──┐
│                          ▼                                                    │
│   ┌─────────────────────────────┐   docker network "omnistor"                 │
│   │ cloudflared (official img)  │──────────────┐   (NO published ports        │
│   │ TUNNEL_TOKEN from .env      │              │    anywhere in this stack)   │
│   └─────────────────────────────┘              ▼                              │
│                                   ┌──────────────────────────────┐            │
│                                   │ app: Node 26 + Hono          │            │
│                                   │ read_only rootfs, caps=none  │            │
│                                   │ ├─ /api/*  authenticated     │            │
│                                   │ ├─ /s/*    public, token     │            │
│                                   │ └─ /       Preact SPA        │            │
│                                   └──────────────┬───────────────┘            │
└──────────────────────────────────────────────────┼────────────────────────────┘
                                                   ▼ bind mount
                                    /storage/omnistor  (host, owned by omni)
                                      blobs/<ab>/<cd>/<sha256>   content-addressed bytes
                                      tmp/<uploadId>.part        chunk staging
                                      omnistor.db                SQLite (node:sqlite)
```

The app container publishes **no host port**. It is not reachable from the
host, the LAN or the internet — only `cloudflared` can talk to it, over the
private Docker network. That is strictly stronger than binding `127.0.0.1`,
because it removes even local-process access.

### Why uploads are chunked

Tunnel traffic crosses the Cloudflare edge, which caps a single request body
at 100 MB on the Free and Pro plans. A plain `multipart/form-data` upload dies
at 100 MB, so the client splits every file into 16 MiB chunks and `PUT`s them
individually. That is the upload path, not a workaround — and it gets
resumability and parallelism for free. Downloads have no such cap and stream
normally with HTTP Range.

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
secrets.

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

### 5. Start it

```bash
make up        # docker compose up -d --build
make verify    # the isolation checks below
make logs
```

Then open https://cloud.omniserv.me. You should get a one-time-PIN prompt.

### Make targets

| Target | What it does |
|---|---|
| `make init-storage` | create `/storage/omnistor` + sentinel, verify the partition |
| `make up` / `make down` | start (building if needed) / stop the stack |
| `make logs` / `make ps` | follow logs / show status and published ports (expected: none) |
| `make rebuild` | `--no-cache --pull` rebuild and recreate |
| `make verify` | run every isolation check |
| `make test` / `make typecheck` / `make build-web` | host-side dev loop |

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
`exp`/`nbf`/`iat` checked. The `CF_Authorization` cookie is never read.

Pinning `aud` is what stops a valid token minted for *a different, less
protected app in the same Zero Trust team* from being replayed here; pinning
`iss` is what ties it to our team. Both are needed.

On top of that there is a server-side `ALLOWED_EMAILS` allowlist, independent
of the Access policy. If the Access policy is ever accidentally widened — to a
whole domain, say — the app still admits only the listed addresses.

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

If you ever redeploy this on **rootful** Docker, change `user: "0:0"` to
`user: "1000:1000"` in `docker-compose.yml` and `chown 1000:1000
/storage/omnistor`. There is deliberately no `USER` line in the Dockerfile —
the uid is a property of the deployment, not the image.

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
attempt can reach it. `make verify` asserts that the compose file contains
exactly one `/storage` bind source and that it is never bare `/storage`.

### The mount sentinel

`/etc/fstab` mounts `/storage` with `nofail`, so a failed mount leaves
`/storage` as an empty directory on the 52 GB root partition. Docker would
cheerfully create `/storage/omnistor` there and start writing — silently
splitting the data set and filling `/`. Two cheap guards:

- the bind mount uses the long syntax with `bind: { create_host_path: false }`,
  so Compose **refuses to start** rather than inventing the directory;
- `/data/.omnistor-volume` records the filesystem's device id and is checked
  at startup (`REQUIRE_VOLUME_SENTINEL=1`); the app exits loudly on a mismatch
  or a missing marker.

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

### Accepted tradeoff, stated plainly

The app container has outbound internet access, which it needs to fetch the
Access JWKS. A fully egress-locked app network would mean proxying JWKS
through another container for little real gain, so it is not done here. If you
later want it, the hook is an `internal: true` network plus a tiny egress
proxy. Until then: a compromise of the app process could phone home. That is
the honest state of it.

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

1. the compose file names exactly one `/storage` bind source and never bare
   `/storage`; the Docker socket appears nowhere
2. no published ports anywhere in the stack
3. `curl http://127.0.0.1:8787/healthz` from the host **fails**, while
   `/healthz` answers from inside the container
4. the container runs as uid 0 while `/storage/omnistor` is owned by host uid
   1000 — i.e. the rootless mapping is intact
5. `touch /` inside the container fails (read-only rootfs)
6. `touch /data/...` succeeds
7. `ls /storage` inside the container fails
8. nothing named `sanos` appears under `/data`
9. `du -sb /storage/sanos` is byte-identical before and after the run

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
`make init-storage`.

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

**Uploads fail at exactly 100 MB**
Something is sending the file in one request — `CHUNK_SIZE` was raised above
the edge cap, or the SPA bundle is stale. Lower `CHUNK_SIZE` back to 16 MiB
and `make rebuild`.

**Uploads rejected with a disk-space error**
Free space on `/storage` fell below `MIN_FREE_BYTES`. That guard exists so a
full partition cannot wedge the other services living on it. Delete something
or lower the threshold deliberately.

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
