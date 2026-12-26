# syntax=docker/dockerfile:1.24.0@sha256:87999aa3d42bdc6bea60565083ee17e86d1f3339802f543c0d03998580f9cb89
# check=error=true
# Build from the repository root:
#   docker build -f deploy/kubernetes/images/mcp-http/Dockerfile -t openslack-mcp-http:local .
FROM oven/bun:1.4.0 AS build

WORKDIR /src
# The bundle is produced from the reviewed lockfile and repository source; no
# prebuilt, untracked http-main.mjs is required in the build context.
COPY . .
RUN bun install --frozen-lockfile --ignore-scripts
RUN mkdir -p /out && bun build apps/mcp/src/http-main.ts --target=node --format=esm --packages=bundle --outfile=/out/http-main.mjs

FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS runtime

WORKDIR /app
COPY --from=build --chmod=0555 /out/http-main.mjs /app/http-main.mjs

USER 65534:65534
EXPOSE 8443

ENTRYPOINT ["/usr/local/bin/node", "/app/http-main.mjs"]
