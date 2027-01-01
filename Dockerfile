# The builder runs on the build host's own architecture whatever the target.
# Every production dependency is pure JavaScript and the native tooling
# (esbuild, rolldown, lightningcss) is dev-only, so the install and compile
# never need emulation; only the small runner stage below is built per target.
#
# The base image is pinned to a digest, so a build only uses one that was in a
# pull request. Dependabot keeps it current, here and in the other Dockerfile.
# Take a new major version once it is the LTS line, in check.yaml too.
FROM --platform=$BUILDPLATFORM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS builder

# /ipp must be node-owned for npm ci; WORKDIR leaves it root-owned on some builders
RUN mkdir /ipp && chown node:node /ipp

USER node
WORKDIR /ipp

# npm ci needs the manifest of every workspace in the root `workspaces` array
COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node shared/package.json shared/
COPY --chown=node:node app/package.json app/
COPY --chown=node:node upload-app/package.json upload-app/
RUN npm ci --workspace=app

COPY --chown=node:node shared/ shared/
COPY --chown=node:node app/ app/
RUN npm run build --workspace=shared --workspace=app

# Production tree with @ipp/core dereferenced from its workspace symlink into a
# real folder (cp -L), so the runner's /app is self-contained. The apps'
# workspace links go first: the runner has IPP at /app, and the upload app
# has no place in this image.
RUN rm -rf node_modules \
    && npm ci --workspace=app --omit=dev \
    && rm -rf node_modules/immich-public-proxy node_modules/immich-public-proxy-upload node_modules/.bin/immich-public-proxy* \
    && cp -rL node_modules /ipp/prod_modules \
    && cd /ipp/prod_modules/@ipp/core \
    && rm -rf src tests tsconfig.json vitest.config.mts dist/tsconfig.tsbuildinfo \
    && rm -f /ipp/app/dist/tsconfig.tsbuildinfo

FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS runner

# tzdata so TZ=America/New_York etc. gives local log timestamps. No curl:
# the healthcheck is `node dist/healthcheck.js`, so the image ships no
# general-purpose HTTP client.
# apk upgrade pulls the fixed busybox (CVE-2026-124747) ahead of the base
# image's rebuild. npm, corepack and yarn are removed: nothing runs them at
# runtime, and npm's bundled node-tar carried 22 HIGH findings.
RUN apk upgrade --no-cache \
 && apk add --no-cache tini tzdata \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* /root/.npm \
 && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg

# IPP stays at /app so the documented /app/dist/invalidRequestHandler.js mount
# keeps working. All configuration is environment variables (CONFIGURATION.md).
WORKDIR /app
COPY --from=builder --chown=root:root /ipp/app/package.json ./
COPY --from=builder --chown=root:root /ipp/prod_modules ./node_modules
COPY --from=builder --chown=root:root /ipp/app/dist ./dist
COPY --from=builder --chown=root:root /ipp/app/public ./public
# The AGPL requires its text to ship with every copy.
COPY --chown=root:root LICENSE ./

# The code is root-owned and the app runs as node, so a compromised process
# cannot rewrite it; nothing writes to disk at runtime. The explicit --chown
# is for buildah, which keeps the builder's owner on COPY --from.
USER node

ARG PACKAGE_VERSION
ENV APP_VERSION=${PACKAGE_VERSION}
ENV NODE_ENV=production

# tini as PID 1 reaps orphaned healthcheck processes, which node does not (GitHub #66).
# -s keeps reaping, without a warning, when PID 1 is already an init (compose `init: true`).
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD ["node", "dist/healthcheck.js"]

ENTRYPOINT ["/sbin/tini", "-s", "--"]
CMD ["node", "dist/index.js" ]
