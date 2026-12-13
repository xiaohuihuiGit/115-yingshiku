FROM node:20-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates tzdata \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY . .
ENV NODE_ENV=production \
    PORT=7788 \
    NO_OPEN=1 \
    TZ=Asia/Shanghai \
    FFMPEG_PATH=/usr/bin/ffmpeg
EXPOSE 7788 7789
VOLUME ["/app/data"]
CMD ["node", "server.js"]
