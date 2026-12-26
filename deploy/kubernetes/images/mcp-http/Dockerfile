# syntax=docker/dockerfile:1.24.0@sha256:87999aa3d42bdc6bea60565083ee17e86d1f3339802f543c0d03998580f9cb89
# check=error=true
# Build from the repository root:
#   docker build -f deploy/kubernetes/images/mcp-http/Dockerfile -t openslack-mcp-http:local .
FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS build

WORKDIR /src
# Use the repository-pinned runtime base for the builder as well. Bun is an
# exact-version build tool here, not an unpinned container base image.
RUN npm install --global bun@1.4.0
COPY . .
RUN bun install --frozen-lockfile --ignore-scripts
RUN bun run build
RUN bun install --frozen-lockfile --production --ignore-scripts

FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS runtime

WORKDIR /app
# Keep the workspace dist layout and module identities intact. In particular,
# governed source binding reads the actual module files and their bounded build
# hash; a generated single-file bundle breaks that binding.
COPY --from=build --chown=65534:65534 /src /app

USER 65534:65534
EXPOSE 8443

ENTRYPOINT ["/usr/local/bin/node", "/app/apps/mcp/dist/http-main.js"]
