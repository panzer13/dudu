# syntax=docker/dockerfile:1

# Build: pure Go (the SQLite driver is modernc.org/sqlite), so no C toolchain and a static binary.
FROM golang:1.26 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/dudu-relay ./cmd/dudu-relay
# The data directory, owned by the unprivileged user the image runs as, so a fresh named volume mounted
# on /data is writable without any setup.
RUN mkdir /out/data

# Run: nothing but the binary. TLS is not done here: nginx in front terminates it and proxies plain HTTP.
FROM gcr.io/distroless/static:nonroot
COPY --from=build /out/dudu-relay /dudu-relay
COPY --from=build --chown=65532:65532 /out/data /data
ENV RELAY_DATA=/data \
    RELAY_LISTEN=0.0.0.0:8080
VOLUME /data
EXPOSE 8080
USER 65532:65532
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["/dudu-relay", "healthcheck"]
ENTRYPOINT ["/dudu-relay"]
CMD ["serve"]
