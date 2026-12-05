# OFI OFO image.
#
# Build from the repository root:
#   docker build -t ofi-ofo .
#   # or: docker compose up -d --build
#
# The gateway runs its TypeScript sources directly under Node's type
# stripping, so there is no build step.

FROM node:26-alpine

# Built-in binaries for the tools that advertise them: ffmpeg (video processing /
# image resize), Poppler and prlimit (PDF processing), git (repo review),
# Python 3 (EPUB lookup), Tesseract with English data (OCR), and the
# OpenSSH client. External dependencies report "unavailable" when missing: a Whisper
# binary/model (transcription), the browser companion (Browse workstation),
# and the Linux X11 desktop session tools (xdotool/ImageMagick import),
# which need a local desktop session the container does not have.
RUN apk add --no-cache android-tools-adb ca-certificates ffmpeg git \
    openssh-client-default openssh-keygen poppler-utils python3 \
    tesseract-ocr tesseract-ocr-data-eng tini util-linux-misc \
  && addgroup -g 10001 ofi \
  && adduser -D -u 10001 -G ofi -h /data ofi \
  && mkdir -p /data \
  && chown ofi:ofi /data \
  && chmod 0700 /data

WORKDIR /app

# Dependencies first, so this layer is cached until the manifests change.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# Runtime sources and the license notice.
COPY src ./src
COPY bin/ofi-ofo.mjs ./bin/
COPY LICENSE ./

# HOME=/data keeps adb's keys (~/.android) and the OpenTunnel identity on the
# data volume instead of the container's ephemeral filesystem.
ENV OFIOFO_DATA_DIR=/data \
  OFIOFO_BIND=0.0.0.0 \
  OFIOFO_PORT=7420 \
  OFIOFO_TUNNEL=1 \
  OFIOFO_TUNNEL_PORT=7421 \
  OFIOFO_TUNNEL_ROUTE=ofi-ofo \
  OFIOFO_LOG_LEVEL=info \
  XDG_CONFIG_HOME=/data/xdg/config \
  XDG_DATA_HOME=/data/xdg/data \
  XDG_STATE_HOME=/data/xdg/state \
  HOME=/data

USER ofi

EXPOSE 7420

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:7420/api/health').then((r) => { if (!r.ok) process.exit(1); }).catch(() => process.exit(1))"

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "src/main.ts", "serve"]
