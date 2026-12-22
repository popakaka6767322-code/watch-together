FROM node:22-slim
# Standalone yt-dlp: bundles Python and curl_cffi (browser impersonation for Cloudflare-protected sites).
# Fetched fresh on every build because sites change often.
ADD https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux /usr/local/bin/yt-dlp
RUN chmod 755 /usr/local/bin/yt-dlp
WORKDIR /app
COPY package.json server.js ./
COPY public ./public
# friends, bans and reports: install.sh mounts a volume here
RUN mkdir /data && chown node /data
USER node
ENV PORT=3000 DATA_DIR=/data
EXPOSE 3000
CMD ["node", "server.js"]
