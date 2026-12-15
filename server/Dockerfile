FROM node:20-slim

# Chromium para o whatsapp-web.js
RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium fonts-liberation ca-certificates \
    && rm -rf /var/lib/apt/lists/*

ENV PUPPETEER_SKIP_DOWNLOAD=true \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    DATA_DIR=/data

WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY . .

VOLUME /data
EXPOSE 3001
CMD ["node", "index.js"]
