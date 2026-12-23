# syntax=docker/dockerfile:1
ARG NODE_IMAGE=node:22-alpine

# Builds the CLI. The output is plain JavaScript, so this stage runs on the build
# host for every target platform.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS build
WORKDIR /src
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build

FROM ${NODE_IMAGE} AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
# The lockfile covers every workspace package, so pnpm needs each package.json
# to resolve it. Only the manifests are copied here, which keeps the install
# layer independent of source changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents packages/*/package.json demos/*/package.json examples/*/package.json website/package.json docs-site/package.json ./
# The package managers are removed once the dependencies are installed: nothing
# needs them at run time, and their bundled dependencies widen the scan surface.
RUN apk upgrade --no-cache \
  && pnpm install --prod --frozen-lockfile --ignore-scripts \
  && ln -s /app/dist/cli-entry.js /usr/local/bin/parabola \
  && mkdir -p /data && chown node:node /data \
  && rm -rf /root/.cache /root/.local/share/pnpm /root/.npm /opt/yarn* \
    /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /usr/local/bin/pnpm /usr/local/bin/pnpx \
    /usr/local/bin/yarn /usr/local/bin/yarnpkg
COPY --from=build /src/dist ./dist
RUN chmod 0755 /app/dist/cli-entry.js
COPY scripts/container-healthcheck.mjs /opt/parabola/healthcheck.mjs

# Numeric, so that an orchestrator can verify the user is not root.
USER 1000:1000
# The default store and cursor directories are relative, so they land here.
WORKDIR /data
VOLUME ["/data"]
EXPOSE 8787 8788
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "/opt/parabola/healthcheck.mjs"]
ENTRYPOINT ["parabola"]
CMD ["help"]
