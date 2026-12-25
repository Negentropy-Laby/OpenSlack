# syntax=docker/dockerfile:1.24.0@sha256:87999aa3d42bdc6bea60565083ee17e86d1f3339802f543c0d03998580f9cb89
# check=error=true

FROM golang:1.26.5@sha256:3aff6657219a4d9c14e27fb1d8976c49c29fddb70ba835014f477e1c70636647 AS build

ENV GOTOOLCHAIN=local
WORKDIR /src
RUN --network=none test -s /etc/ssl/certs/ca-certificates.crt
COPY go.mod go.sum ./
RUN go mod download && go mod verify
COPY cmd ./cmd
COPY internal ./internal
COPY authoritycontract ./authoritycontract
COPY budgetcontract ./budgetcontract
COPY runnerbindingcontract ./runnerbindingcontract
COPY runnerprotocol ./runnerprotocol
COPY *.go ./
RUN --network=none CGO_ENABLED=0 GOCACHE=/tmp/go-cache go build -mod=readonly -trimpath -buildvcs=false -ldflags="-s -w -buildid=" -o /runner-server ./cmd/runner-server

FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS runtime

COPY --from=build /runner-server /runner-server
COPY --chown=65534:65534 runner-bundle /opt/openslack/runner-bundle
USER 65534:65534
EXPOSE 8081
ENTRYPOINT ["/runner-server"]
