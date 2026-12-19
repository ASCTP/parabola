# syntax=docker/dockerfile:1
ARG NODE_IMAGE=node:22-alpine

# Packs the package exactly as it would be published. The output is plain
# JavaScript, so this stage runs on the build host for every target platform.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS build
WORKDIR /src
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build && pnpm pack --pack-destination /out

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
COPY --from=build /out/*.tgz /tmp/parabola.tgz
# The package managers are removed once the package is installed: nothing needs
# them at run time, and their bundled dependencies widen the scan surface.
RUN apk upgrade --no-cache \
  && npm install --global --omit=dev --no-audit --no-fund /tmp/parabola.tgz \
  && mkdir -p /data && chown node:node /data \
  && rm -rf /tmp/parabola.tgz /root/.npm /opt/yarn* \
    /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /usr/local/bin/yarn /usr/local/bin/yarnpkg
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
