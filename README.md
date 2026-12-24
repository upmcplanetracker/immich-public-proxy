# Immich Public Proxy (fork)

Immich Public Proxy (IPP) sits between the internet and your [Immich](https://immich.app) server and serves only what you've shared with a public link, so Immich itself can stay private. It needs no API key and stores nothing. An optional second container lets visitors upload photos to a share.

> Fork of **[Immich Public Proxy](https://github.com/alangrainger/immich-public-proxy)** by **[Alan Grainger](https://github.com/alangrainger)**. Thanks to Alan: all of the original design and nearly all of the code are his. If you want the supported version, use his ([upstream docs](https://docs.ipp.nz)). Problems with this fork belong here, not upstream.

**Added here:** saving photos straight to a phone's photo library, saving a selection as separate files, tar downloads, gallery pages, archive uploads, stricter limits and headers, better logs, and settings by environment variable only. [Full comparison](docs/SETUP.md#what-is-different-in-this-fork) with upstream 4.3.1, made 2026-12-24.

> [!WARNING]
> **AI-written code.** This fork is 100% AI-coded. Every change was written by an AI assistant (Claude) at my direction, then built and tested before it was committed. Review it before trusting it with anything that matters.

## Quick start

Images (`linux/amd64`, `linux/arm64`):

- `ghcr.io/upmcplanetracker/immich-public-proxy:latest`: the proxy
- `ghcr.io/upmcplanetracker/immich-public-proxy-upload:latest`: optional visitor upload service

1. Copy [.env.example](.env.example) to `ipp.env`. Change `IMMICH_URL` to Immich's address as seen from the container (not your public URL), and set `TZ`.
2. Run the container with that file. See [docker-compose.yml](docker-compose.yml), or the [Podman Quadlet example](docs/SETUP.md#podman-quadlet-rootless).
3. Put it behind your reverse proxy and check that `https://your-ipp-host/share/healthcheck` returns `ok`.
4. In Immich, go to **Administration → Settings → Server Settings** and set **External domain** to your IPP URL. New share links then point at IPP.

## Documentation

- **[CONFIGURATION.md](CONFIGURATION.md)**: every environment variable (generated from the config schema)
- **[docs/SETUP.md](docs/SETUP.md)**: what's different from upstream, Quadlet and compose setup, the upload service, how sharing works, reverse proxy notes, releasing and development

## License

[AGPL-3.0](LICENSE), for both the original code (© Alan Grainger and contributors) and the changes made here since December 2026. The AGPL requires a fork to keep the same license, and anyone who runs a modified copy for other people must offer them its source. Credit again to Alan Grainger for Immich Public Proxy, and to Dmytro Semenov for PhotoSwipe (MIT).

## Hobby project

I'm a hobbyist. This isn't meant for sale, and I never intend to make money from this fork. No thanks needed: I'm not doing this for attention.
