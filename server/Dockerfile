# syntax=docker/dockerfile:1.7
# Multi-stage build for the Faultline Go services.
#   docker build -t faultline-relay server/                       (relay, default)
#   docker build -t faultline-api --build-arg CMD=api server/
ARG GO_VERSION=1.24

FROM golang:${GO_VERSION}-alpine AS build
WORKDIR /src
ENV CGO_ENABLED=0 GOTOOLCHAIN=local
COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY . .
ARG CMD=relay
ARG VERSION=dev
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    go build -trimpath -ldflags="-s -w -X main.version=${VERSION}" -o /out/server ./cmd/${CMD}
RUN mkdir /out/data

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/server /server
# Mount point for the api's API_DATA_DIR; a new named volume inherits the owner.
COPY --from=build --chown=nonroot:nonroot /out/data /data
USER nonroot:nonroot
# The relay keeps undelivered matches here; mount a volume so they survive the container.
ENV RELAY_SPOOL_DIR=/data/spool
EXPOSE 8080 8081
ENTRYPOINT ["/server"]
