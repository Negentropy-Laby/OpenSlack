FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

WORKDIR /app
COPY --chmod=0555 http-main.mjs /app/http-main.mjs

USER 65534:65534
EXPOSE 8443

ENTRYPOINT ["/usr/local/bin/node", "/app/http-main.mjs"]
