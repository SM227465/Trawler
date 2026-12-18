# syntax=docker/dockerfile:1
#
# rclone-extra: an UNOFFICIAL fork of rclone that adds a TeraBox backend.
# Upstream rclone has none (checked against v1.75.0 and the beta image), and
# TeraBox publishes no API an individual can use, so the backend signs in with
# the browser's `ndus` session cookie.
#
# This image runs as its OWN daemon (the `rclone-terabox` service), never in
# place of the official one. It only ever holds the TeraBox cookie, and its
# network cannot reach the main rclone daemon, Postgres or qBittorrent. If the
# fork breaks, goes stale or ships something it should not, the damage stops at
# TeraBox, and Drive and S3 keep running stock upstream rclone.
#
# Built from SOURCE at a pinned COMMIT, not from the release zip: the zip is a
# binary nobody here can read, and a tag can be moved after the fact. Fetching
# by commit hash means the bytes compiled are the bytes that were reviewed.
# To upgrade, change both values below together and re-read
# backend/terabox/ in the new commit.
#
# Cross-compiled on the BUILD platform: Go targets arm64 natively, so CI does
# not compile rclone under QEMU, which would take the better part of an hour.
# Never build this on the server: compiling rclone needs 2-3 GB of RAM.

ARG GO_VERSION=1.26

FROM --platform=$BUILDPLATFORM golang:${GO_VERSION}-alpine AS build
ARG TARGETOS
ARG TARGETARCH
ARG RCLONE_EXTRA_TAG=v1.76.1-extra
ARG RCLONE_EXTRA_COMMIT=2447ca10115d02f3a171d23e5ad1a7b660b1ced9

RUN apk add --no-cache git
WORKDIR /src
RUN git init -q . \
	&& git remote add origin https://github.com/gulp79/rclone-extra.git \
	&& git fetch -q --depth 1 origin "${RCLONE_EXTRA_COMMIT}" \
	&& git checkout -q FETCH_HEAD \
	&& test "$(git rev-parse HEAD)" = "${RCLONE_EXTRA_COMMIT}" \
	&& test -f backend/terabox/terabox.go

RUN --mount=type=cache,target=/go/pkg/mod \
	--mount=type=cache,target=/root/.cache/go-build \
	CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} \
	go build -trimpath \
		-ldflags "-s -w -X github.com/rclone/rclone/fs.Version=${RCLONE_EXTRA_TAG}" \
		-o /out/rclone .

FROM alpine:3.24
RUN apk add --no-cache ca-certificates tzdata
COPY --from=build /out/rclone /usr/local/bin/rclone
ENTRYPOINT ["rclone"]
