FROM node:22-slim
# yt-dlp needs Python; it is fetched fresh on every build because sites change often.
RUN apt-get update && apt-get install -y --no-install-recommends python3 ca-certificates curl \
 && curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
 && chmod +x /usr/local/bin/yt-dlp && apt-get purge -y curl && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json server.js ./
COPY public ./public
USER node
ENV PORT=3000
EXPOSE 3000
CMD ["node", "server.js"]
