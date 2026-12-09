# Bot Telegram + Render Hub untuk home server (Linux x86_64, iGPU Intel).
FROM node:24-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    NODE_ENV=production

# ffmpeg + driver Mesa/VA-API Intel (WebGL lewat iGPU, encoder Quick Sync opsional) + font dasar
RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg ca-certificates tzdata \
      libgl1-mesa-dri libegl1 libgles2 mesa-va-drivers i965-va-driver vainfo \
      fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev \
    && npx playwright install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/* /root/.npm

COPY src ./src
COPY scripts ./scripts

# Jalan sebagai user non-root; folder data di-mount dari host.
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node

EXPOSE 8080
CMD ["node", "src/index.js"]
