FROM node:20-slim

# Install ffmpeg (includes ffprobe) and CA certificates, then clean apt cache
RUN apt-get update && \
    apt-get install -y --no-install-recommends ffmpeg ca-certificates && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000

COPY package*.json ./

# Use deterministic lockfile install when package-lock.json is committed
RUN if [ -f package-lock.json ]; then \
      npm ci --omit=dev; \
    else \
      npm install --omit=dev; \
    fi

COPY src ./src
COPY public ./public

# Ensure runtime directories exist for volume mounts and temp processing
RUN mkdir -p /app/auth_info /app/tmp

EXPOSE ${PORT}

CMD ["node", "src/index.js"]
