FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS base

FROM base AS tools
ARG TARGETARCH
COPY deploy/vps/cli.mjs /cli.mjs
RUN node /cli.mjs "$TARGETARCH" && tar -C /staging -xzf /staging/skill.tar.gz && /staging/dreamina-canvas --format json version

FROM base AS modules
WORKDIR /app
COPY package*.json ./
# Use the platform packages pinned in package-lock. Do not auto-install GPU runtimes.
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts --no-audit --no-fund

FROM modules AS build
COPY scripts ./scripts
COPY drizzle ./drizzle
COPY src ./src
COPY static ./static
COPY svelte.config.js vite.config.ts tsconfig.json server.js ./
ENV VITE_MYTHENGINE_VPS=1
ARG REVISION=local
RUN MYTHENGINE_BUILD_ID="$REVISION" npm run build
RUN --mount=type=cache,target=/root/.npm npm prune --omit=dev --no-audit --no-fund --ignore-scripts --offline

FROM base AS app
WORKDIR /app
COPY --from=tools /staging/dreamina-canvas /usr/local/bin/dreamina-canvas
COPY --from=tools /staging/dreamina-canvas-cli /opt/skills/dreamina-canvas-cli
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/build ./build
COPY scripts ./scripts
COPY drizzle ./drizzle
COPY package.json server.js ./
ARG UPDATE_BRANCH=master
ENV MYTHENGINE_UPDATE_BRANCH=$UPDATE_BRANCH
COPY deploy/vps/start.sh /usr/local/bin/start-journal
# The slim image has no system trust store. Supply the same Mozilla roots Node uses to the CLI.
RUN mkdir /app/data && chown node:node /app/data && chmod 755 /usr/local/bin/start-journal \
    && node -e "require('node:fs').writeFileSync('/opt/dreamina-roots.pem', require('node:tls').rootCertificates.join('\n'))"
ENV SSL_CERT_FILE=/opt/dreamina-roots.pem
ENV NODE_ENV=production HOME=/home/node MYTHENGINE_HOST=0.0.0.0 MYTHENGINE_PORT=5174 MYTHENGINE_VPS=1
USER node
EXPOSE 5174
ENTRYPOINT ["/usr/local/bin/start-journal"]
