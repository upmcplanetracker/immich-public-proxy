# Immich Public Proxy: setup and reference

Deployment, sharing and development notes. The full list of environment variables is in [CONFIGURATION.md](../CONFIGURATION.md) (generated from the config schema). [Back to the README](../README.md).

## What is different in this fork

*Compared on 2026-12-30 with upstream **4.3.2** (commit [`d0d79da`](https://github.com/alangrainger/immich-public-proxy/commit/d0d79da),
2026-12-30). The fork's version is **v1.1.18**; the two number their versions separately. This fork started from
upstream 4.2.0 in December 2026. Upstream may have changed since.*

Both are licensed under AGPL-3.0, which requires a fork to keep the same license. The gallery, upload and
password pages link to this fork's source code, because the AGPL requires a modified version to offer it to its visitors. If you
change the code yourself, point `SOURCE_URL` in `shared/src/view/source.tsx` at your own copy.

### Only in this fork

**Downloading and browsing**

- **Selected items as separate files**, not only as one archive.
- **Share button on phones**, for the selected items and for a single open photo or video. It opens the phone's share
  sheet, which on an iPhone can save them straight to Photos. It needs HTTPS and a browser that can share files.
  Android browsers based on Chromium take at most 10 files or 50 MB at a time, and no HEIC, RAW, MOV or M4V.
  Elsewhere the limit is 500 MB for one file, set here because the file has to fit in the phone's memory. A file over
  the limit has its share button dimmed, and a tap says why; the download button still works. Large files show how much
  has loaded.
- **Select button on touch screens.** Holding a photo still selects it too.
- **Fits an iPhone's screen.** In landscape the photo uses the whole screen, with the buttons clear of the notch and
  the home indicator. Saved to the Home Screen, a gallery has a proper icon.
- **Archives as `.zip`, `.tar` or `.tar.gz`**, or none at all. Upstream has zip. See [Download formats](#download-formats).
- **Gallery pages:** 25, 50, 100, 200 or all photos at a time, with first, previous, next and last page. The visitor's
  choice is remembered; `IPP_GALLERY_PAGE_SIZE` sets the starting one. "Download all" is always the whole share.
- **Selecting across pages.** The button selects the page first, then the whole share, then nothing. The selection is
  kept from page to page, and a line under the toolbar says when photos on other pages are in it, with "Deselect all".
- **JPEG XL thumbnails.** Immich 4 can make them. Upstream passes them on too, but names a downloaded one `.jpg`, and
  shows nothing in a browser that can't display them. Here the file is named `.jxl`, and the page says why it's blank.
  See [JPEG XL](#jpeg-xl).
- **Videos the browser can't play say so**, with a download link where downloads are allowed. Upstream shows an empty player.

**Uploading**

- **Archive uploads.** The upload page takes `.zip`, `.tar`, `.tar.gz` and `.gz`, and sends the photos and videos inside.
  The visitor's browser does the unpacking, so the server never opens an archive. Each photo counts towards
  `IPP_UPLOAD_RATE_LIMIT` (60 a minute by default), so raise that for large archives.

**Security**

- `IPP_ALLOW_DOWNLOAD` also refuses direct `/original` URLs, rather than only hiding the buttons.
- Wrong passwords count per visitor (10 by default; IPv6 per /64) and also per share across all visitors (50). Upstream
  has the first limit, at 50.
- Limits on unknown share links and on archive downloads running at once per visitor. The first also holds when the
  guesses are sent all at once (before v1.1.10 they all reached Immich).
- The upload limit counts an IPv6 visitor by their /64, not by an address they can change for every file.
- A strict Content-Security-Policy with no inline scripts, `Referrer-Policy: same-origin`, and framing protection on
  every page.
- The session cookie is `Secure` over HTTPS and encrypted with AES-256-GCM (upstream: AES-256-CBC). Shares with the
  same password take one entry in it, so dozens can be unlocked at once.

**Running it**

- **Configuration is environment variables only.** There is no `config.json`. Every option has a variable, such as
  `IPP_GALLERY_SINGLE_IMAGE=true`. Invalid values log a warning and fall back to the default. Unknown `IPP_*`
  variables are reported with a "did you mean" suggestion. A leftover `CONFIG` or `IPP_CONFIG` variable stops the
  container at startup, so an old config is never silently ignored.
- **Logging rewritten.** Levels are `LOG_LEVEL=error|warn|info|debug|trace`. Timestamps use local time (set `TZ`),
  with milliseconds and the UTC offset. Each line has a component tag (`[immich]`, `[share]`, `[zip]`, `[upload]`,
  `[http]`). Share keys are always shortened in logs. `debug` adds a per-request access log. Startup logs the Immich
  version and API set. Browser names, album titles and error messages can't fake a log line or send codes to your
  terminal.
- **Trusts proxies on private addresses by default** (`IPP_TRUST_PROXY`), so limits and logs see the visitor's own
  address. Upstream has the option, off by default.
- **[Metrics](#metrics)** for Prometheus, off by default.
- **Images are scanned for known vulnerabilities** (Trivy) before publishing, and the published ones again every week.

### Only in upstream

- `config.json`, a [documentation site](https://docs.ipp.nz), and images on Docker Hub as well as GHCR.
- Support from the author, and issue templates and a contributor guide to go with it.

### Taken from upstream since the fork

- 360° photo viewer with the little-planet view (4.3.0). `IPP_LIGHTBOX_PANORAMA=false` turns it off. It loads the
  preview; `IPP_MAX_ZOOM_QUALITY=fullsize` makes it sharper.
- All spellings of a share key count as one for the password limit (GHSA-mjj4-p2jx-fmg2), custom links with any
  characters, and iPhone `.mov` files playing in Chrome and Edge.
- An upload cancelled after its last byte is still stored by Immich. It now counts against `IPP_UPLOAD_BYTE_BUDGET`,
  is logged, and the owner is notified (4.3.2, GHSA-m866-8q4q-g44p). Here only uploads sent in chunks were affected.
- Pages follow the device when it switches between light and dark
  ([PR #333](https://github.com/alangrainger/immich-public-proxy/pull/333) by Awesome-E).
- One cookie entry per password, from [PR #327](https://github.com/alangrainger/immich-public-proxy/pull/327) by DevAkre,
  not merged upstream at the time of the comparison.

### JPEG XL

Immich 4 can make its thumbnails and previews as JPEG XL (**Administration > Settings > Image Settings**, one format for
each size). IPP passes on what Immich has, so visitors need a browser that shows it: Chrome 155 or newer, or Safari 17 or
newer. Others see a message instead of the photos. Most link previews (iMessage, WhatsApp and so on) can't show it either
and come without a picture. If that matters, choose WebP or JPEG there. IPP logs a warning, once per start, when it comes
across JPEG XL.

Photos that are JPEG XL themselves need nothing special: visitors see Immich's preview, and a download is the original.
They can be uploaded, too.

### Immich versions

Immich 3.0 and newer. Nothing IPP calls is among what Immich 4.0 marks for removal in 5.0. Immich calls the timeline
endpoints, which list an album's photos, internal, so those can still change without notice.

## Images

| Image | Purpose |
|---|---|
| `ghcr.io/upmcplanetracker/immich-public-proxy:latest` | The proxy (gallery, downloads, password pages) |
| `ghcr.io/upmcplanetracker/immich-public-proxy-upload:latest` | Optional visitor upload service |

Built by `.github/workflows/ci.yaml`: one build per image, linux/amd64 and linux/arm64, pushed to GHCR with the repository's
`GITHUB_TOKEN`. Pushing commits never publishes anything. Only these do, once the checks below pass:

- **Pushing a `v*` tag** (a release) publishes `X.Y.Z`, `X.Y`, `latest` and `sha-<short>`.
- **Running it by hand** (Actions tab → Build and publish Docker images → Run workflow) builds the chosen branch as
  `edge` and `sha-<short>`, for testing. `latest` and the version tags are left alone.

**Versions.** This fork has its own version line, starting at 1.0.0. It was forked from upstream 4.2.0, and the two
are unrelated. The version is the git tag: the running app reports the release (`1.2.0`), or `<latest release>-<sha>` for a manual build, in its
startup log. Static files are cache-busted with that version, so every build gets fresh CSS and JS.

To release:

```sh
git switch main && git pull
git tag v1.2.0 && git push origin v1.2.0
```

`package.json` only names the version in local development. To update it, run `npm run bump -- 1.2.0` in a PR.

**Dependabot** (`.github/dependabot.yml`) opens weekly PRs on Mondays for npm, the Docker base image and GitHub
Actions. Minor and patch updates are grouped, one PR per ecosystem; majors get their own PR. Merging doesn't publish;
the update ships with your next release tag. The base image is pinned to a digest, so its updates only come this way.

**Checks** (`.github/workflows/check.yaml`) run on every PR and every push to main: lint, build, unit tests, and a
build and start of both images.

**Upstream** (`.github/workflows/upstream.yml`) looks every Monday whether the original has changed since the comparison
[at the top of this page](#what-is-different-in-this-fork), and opens an issue with the list if so. After comparing, set `COMPARED` in that file.

## Quick start

1. Copy [.env.example](../.env.example) to `ipp.env`. Every variable in it is already set to its default. Change
   `IMMICH_URL` to Immich's address as seen from the container (not your public URL), and set `TZ`.
2. Run the container with that file (Quadlet, compose or `podman run`; examples below).
3. Put it behind your reverse proxy and check that `https://your-ipp-host/share/healthcheck` returns `ok`.
4. In Immich, go to **Administration → Settings → Server Settings** and set **External domain** to your IPP URL.
   Share links Immich creates from then on point at IPP.

### Podman Quadlet (rootless)

`~/.config/containers/systemd/immich-public-proxy.container`:

```ini
[Unit]
Description=Immich Public Proxy

[Container]
Image=ghcr.io/upmcplanetracker/immich-public-proxy:latest
ContainerName=immich-public-proxy
EnvironmentFile=%h/immich-public-proxy/ipp.env
PublishPort=3000:3000
ReadOnly=true
DropCapability=ALL
NoNewPrivileges=true
HealthCmd=node dist/healthcheck.js
HealthStartPeriod=10s
AutoUpdate=registry
# Give IPP_SHUTDOWN_TIMEOUT (default 8 s) room to finish open transfers
StopTimeout=15

[Service]
Restart=always

[Install]
WantedBy=default.target
```

Then run `systemctl --user daemon-reload && systemctl --user start immich-public-proxy`.

The images don't include curl. Healthchecks run `node dist/healthcheck.js`, which asks the app's own healthcheck
URL and exits non-zero on failure or after 4 s; an older `HealthCmd=curl ...` line has to be changed to it.

Put settings in the `EnvironmentFile=` rather than in `Environment=` lines. Podman reads an env file literally, but
systemd splits `Environment=` values at spaces and strips quotes. That breaks any value with spaces or JSON in it
(`IPP_CONTENT_SECURITY_POLICY`, `IPP_TRUST_PROXY`, `IPP_RESPONSE_HEADERS`, `IPP_LIGHTBOX_OPTIONS`,
`IPP_UPLOAD_NOTIFY_HEADERS`). IPP spots this and falls back to the default with a warning. Simple values such as
`Environment=IPP_ALLOW_DOWNLOAD=1` are fine either way. Only set what you change: an unset variable already uses its
default.

### Docker / Podman Compose

See [docker-compose.yml](../docker-compose.yml). Either uncomment its `env_file:` line and point it at your env file, or
list the variables under `environment:`.

### Upload service (optional)

Run `immich-public-proxy-upload` the same way, with its own port (for example, `3001:3000`) and the same
`IMMICH_URL` and `PUBLIC_BASE_URL`. Its healthcheck is also `node dist/healthcheck.js` (it checks
`http://localhost:3000/healthcheck`). Your reverse proxy
should route `/upload/*` on the IPP hostname to it. IPP's `IPP_UPLOAD_URL` defaults to `/upload`, and the gallery
only shows the "Add photos" button when that path answers.

The container also includes a CLI that tags visitor uploads in Immich by the name in their filename. It needs an
Immich API key:

```sh
podman exec -e IMMICH_API_KEY=<key> ipp-upload node dist/tag-uploads.js          # dry run
podman exec -e IMMICH_API_KEY=<key> ipp-upload node dist/tag-uploads.js --apply
```

## Download formats

Downloads are off until you set `IPP_ALLOW_DOWNLOAD` to `1` or `2`. After that, visitors can always save selected items as
separate files. `IPP_DOWNLOAD_FORMATS` only sets which archives they can choose as well:

| `IPP_DOWNLOAD_FORMATS` | Separate files | Archives | "Download all" |
|---|---|---|---|
| not set | Yes | `.zip` (the default), `.tar`, `.tar.gz` | Yes |
| `zip` | Yes | `.zip` only | Yes |
| `tar, zip` | Yes | `.tar` (the default), `.zip` | Yes |
| `none` | Yes | None | No, as it is always an archive |

`IPP_GALLERY_SHOW_DOWNLOAD_ZIP=false` hides all of these buttons, separate files included. The download and share
buttons on a single open photo have their own setting, `IPP_LIGHTBOX_SHOW_DOWNLOAD`.

## Restarts and outages

Nothing is stored on disk. What a restart, or Immich being away, does:

| What | On a restart | While Immich is away |
|---|---|---|
| Unlocked password-protected shares | Locked again, unless `IPP_SESSION_SECRET` is set (`openssl rand -hex 32`, the same value on both containers) | Stay unlocked |
| Galleries and photos | Back at once; the first view asks Immich for the list again | HTTP 503 with `Retry-After`, never counted as an unknown link or a wrong password |
| Zip downloads | Get `IPP_SHUTDOWN_TIMEOUT` to finish, then break visibly | HTTP 503 before the zip has started, a visible break after; no zip is quietly missing files |
| Single photo and video downloads | The same, but the browser's Resume carries on where it stopped | The same |
| Visitor uploads | The page sends the file again by itself for about 30 seconds, then offers Retry. Immich can't resume, so a chunked file starts over | The same |
| Rate limits and lockouts | Start from zero | Unaffected |

Sending a file twice is safe: Immich recognises it by checksum and keeps one copy.

The healthcheck fails while Immich is away, or when something else answers at `IMMICH_URL`. That's for monitoring. Don't
have Podman act on it (`HealthOnFailure=kill` or `restart`): restarting IPP doesn't bring Immich back, and cuts off
whatever is in progress.

## Metrics

Set `IPP_METRICS_PORT=9090` and the container also serves Prometheus metrics at `http://<container>:9090/metrics`. The
metrics have their own port so that the public one can't expose them. Publish it on a LAN address
(`PublishPort=192.168.1.10:9090:9090`), or let Prometheus reach it over the Podman network and publish nothing. Give
each container a different host port.

| Metric | Counts |
|---|---|
| `ipp_uploads_total{result}` | Uploads by outcome: `created`, `duplicate`, `failed`, `cancelled` |
| `ipp_upload_bytes_total` | Bytes Immich confirmed |
| `ipp_upload_notifications_lost_total` | Webhooks given up on |
| `ipp_immich_unavailable_total` | Requests refused because Immich gave no usable answer |
| `ipp_immich_up` | 1 or 0: whether Immich answered last time |
| `ipp_wrong_passwords_total`, `ipp_lockouts_total{limit}` | Wrong passwords, and limits reached |

Labels never carry a share, visitor or file name. Uploads refused before reaching Immich, such as a file over the size
limit, aren't counted.

## How sharing works

### Multiple Immich users

IPP isn't tied to a user. The share key in the URL is the only credential: for `/share/<key>`, IPP asks Immich about
that key exactly as an anonymous browser would, and Immich answers with the link's owner and photos. IPP has no login,
no API key and no list of users, so every user on the server can share through it.

- **Per-link options are each user's own:** password, expiry, "Allow download" (when `IPP_ALLOW_DOWNLOAD=1`),
  "Show metadata" (off hides metadata even where `IPP_SHOW_METADATA_*` would show it) and "Allow public user to
  upload".
- **`IPP_*` settings apply to every user's shares.** They set the ceiling: which metadata fields can show, download
  quality, gallery layout.
- **Visitor uploads** go to the user who owns the shared link, in that share's album.
- **Nothing outside a shared link is reachable.** The most a visitor can see is what that one key covers.

### Two domains: Immich and the share domain

Immich's **Administration → Settings → Server Settings → External Domain** only changes the URL Immich puts in the
share links it hands out. It doesn't move Immich. With Immich at `immich.example.com` and IPP at
`photos.example.com`:

1. Set External Domain to `https://photos.example.com`. Every user's Share button now produces
   `https://photos.example.com/share/<key>`, or `/s/<slug>` for custom URLs, and IPP serves both. Immich stores the
   key, not the domain, so links created earlier move to the new domain too.
2. Route `photos.example.com` only to IPP (port 3000). Nothing under it should reach Immich.
3. Set `PUBLIC_BASE_URL=https://photos.example.com` so link previews in messaging apps use the right address.
4. If you run the upload service, route `photos.example.com/upload/*` to it.
5. Keep `immich.example.com` on your LAN or VPN if you can. Immich still answers `/share/<key>` on its own domain, so
   if it is public, IPP is a second way in rather than the only one.

Check: open a new share link in a private window. The address should be `photos.*`, and IPP logs
`Viewed share abc123… (N items) from` and your public IP.

To migrate from upstream's `config.json`, write each JSON path in upper snake case: `ipp.gallery.singleImage` becomes
`IPP_GALLERY_SINGLE_IMAGE`, and `ipp.upload.maxFileSize` becomes `IPP_UPLOAD_MAX_FILE_SIZE`.

## Reverse proxy notes

- **VPS over WireGuard:** use the VPS proxy's `reverse_proxy` (Caddy) or `proxy_pass` (nginx) to IPP's tunnel
  address. Don't DNAT the port straight through, or every visitor shows up as the VPS. With `LOG_LEVEL=debug`, the
  `[http]` lines should show public visitor IPs.
- **Cloudflare:** request bodies are capped at 100 MB, so set `IPP_UPLOAD_CHUNK_SIZE=90` for uploads. Bypass the
  cache for `/share/video/*`.
- **HSTS** belongs on the proxy in front, since IPP only ever sees plain HTTP.

Details are in [CONFIGURATION.md](../CONFIGURATION.md#behind-a-vps-reverse-proxy-over-wireguard).

## Packages

The repository is an npm workspace with three packages:

| Package | Path | What it is |
|---|---|---|
| `@ipp/core` | `shared/` | Shared code: Immich client, config schema and loader, logging, sessions, security headers, page rendering |
| `immich-public-proxy` | `app/` | The proxy: share pages, gallery, lightbox, assets, zip downloads |
| `immich-public-proxy-upload` | `upload-app/` | The upload service and the `tag-uploads` CLI |

Runtime dependencies (nothing else ships in the images):

| Dependency | Used for |
|---|---|
| `express` 5 | HTTP server and routing |
| `cookie-session` | Signed session cookie holding encrypted share passwords (1 hour) |
| `preact` 11, `preact-render-to-string` | Server-rendered HTML pages |
| `archiver` 8 | Streaming "download all" zip and tar files |
| `dayjs` | Dates and log timestamps |
| `dotenv` | Optional `.env` file in the working directory |
| `tslib` | TypeScript helpers |

Vendored in the browser: [PhotoSwipe](https://photoswipe.com/) (lightbox), thumbhash (blurred placeholders) and
Pico CSS (password page).

Build and test tools: TypeScript 6, Vitest 5, ESLint 10 (neostandard + typescript-eslint, `eslint.config.mjs`), tsx and concurrently.

## Development

Requires Node 22.12 or newer (archiver 8 is ESM-only and is loaded with `require(esm)`) and npm 11. The lockfile is generated with npm 11, because npm 10 crashes on this workspace.

```sh
npm ci
npm run build          # shared, app, upload-app
npm test               # unit tests for all three packages
npm run lint
npm run docs:config    # regenerate CONFIGURATION.md and .env.example after changing the schema
npm run dev            # watch mode for everything
```

To add an option, add one entry to `shared/src/config/schema.ts`, read it with `getConfigOption('ipp.x.y')`, and
run `npm run docs:config`. A test fails if the docs are stale.

Conventions: log through `log.child('<component>')` at the right level (never raw `console.*` in server code), mask
share keys with `maskKey`/`maskPath`, and keep pages free of inline scripts (the CSP blocks them).
