# Fieldscope — evidence-first OT/IT diagnostics workbench.
#
# Multi-stage build: server deps (native better-sqlite3 compiled where no
# prebuild exists) and the Vite client build happen in full toolchain images;
# the runtime is a slim image running as an unprivileged user with the evidence
# store on a /data volume.
#
#   docker build -t fieldscope .
#   docker run -p 127.0.0.1:25100:25100 -v fieldscope-data:/data fieldscope
#
# Note the container-vs-instrument tradeoff: TCP/UDP drivers (Modbus, EtherNet/IP,
# MQTT, SNMP, DNS, TLS, TCP probe) work fully. The ICMP driver shells out to the
# system `ping`, installed below; it relies on NET_RAW, which Docker grants by
# default. L2/pcap tiers are out of container scope by design (§10).

FROM node:22-bookworm AS server-deps
WORKDIR /build
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev

# Full server deps (incl. devDependencies like aedes) for the sim-lab image only.
FROM node:22-bookworm AS server-deps-all
WORKDIR /build
COPY server/package.json server/package-lock.json ./
RUN npm ci

FROM node:22-bookworm AS client-build
WORKDIR /build
COPY client/package.json client/package-lock.json ./
RUN npm ci
COPY client/ ./
RUN npm run build

# Sim-lab image (docker compose --profile lab): every protocol simulator. Ships
# the full dependency set so the MQTT broker sim (aedes, a devDependency) runs.
FROM node:22-bookworm-slim AS simlab
ENV NODE_ENV=production
WORKDIR /app
COPY --from=server-deps-all /build/node_modules server/node_modules
COPY server/ server/
CMD ["node", "server/test/sim-lab.js"]

# Default (last) stage: the workbench runtime — production deps only, unprivileged.
FROM node:22-bookworm-slim AS runtime
LABEL org.opencontainers.image.source="https://github.com/zbest1000/fieldscope" \
      org.opencontainers.image.description="OT/IT diagnostics workbench" \
      org.opencontainers.image.licenses="MIT"
# HOST: port mapping cannot reach a server on the container's own loopback. The
# publish address (-p 127.0.0.1:…) decides who can connect.
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=25100 \
    FIELDSCOPE_DATA=/data
WORKDIR /app

COPY --from=server-deps /build/node_modules server/node_modules
COPY server/ server/
COPY --from=client-build /build/dist client/dist

RUN apt-get update && apt-get install -y --no-install-recommends iputils-ping \
    && rm -rf /var/lib/apt/lists/*

RUN groupadd -r fieldscope && useradd -r -g fieldscope fieldscope \
    && mkdir -p /data && chown -R fieldscope:fieldscope /data

USER fieldscope
EXPOSE 25100
VOLUME /data

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||25100)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/index.js"]
