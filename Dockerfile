# ag-tls relay build (the Antigravity channel's mandatory Go TLS sidecar).
# Baked into .agtls/bin so the runtime's auto-provisioning finds it with
# zero configuration and never downloads a toolchain inside the container.
FROM golang:1.26-alpine AS agtls
WORKDIR /src
COPY ./app/agtls-src/go.mod ./
COPY ./app/agtls-src/src ./src
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o /out/ag-tls ./src

# Build stage
FROM node:20-alpine AS build
WORKDIR /usr/src/app
COPY ./app .
RUN npm install
RUN npm run compile

# Production stage
FROM node:20-alpine
WORKDIR /usr/src/app
COPY --from=build /usr/src/app/lib ./lib
COPY --from=build /usr/src/app/package.json ./package.json
COPY --from=build /usr/src/app/package-lock.json ./package-lock.json
# The relay binary lands where resolveAgTlsBinaryPath() looks (no source in
# the slim image, so the cache hit short-circuits and nothing rebuilds).
# Docker's TARGETARCH is amd64/arm64; Node's process.arch is x64/arm64.
COPY --from=agtls /out/ag-tls /tmp/ag-tls
ARG TARGETARCH
RUN case "${TARGETARCH}" in \
      amd64) NODE_ARCH=x64 ;; \
      *) NODE_ARCH="${TARGETARCH}" ;; \
    esac \
    && mkdir -p ".agtls/bin/${NODE_ARCH}-linux" \
    && mv /tmp/ag-tls ".agtls/bin/${NODE_ARCH}-linux/ag-tls" \
    && chmod +x ".agtls/bin/${NODE_ARCH}-linux/ag-tls"
RUN npm ci --omit=dev

EXPOSE 3030
CMD ["node", "lib"]
