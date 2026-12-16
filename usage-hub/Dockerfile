FROM node:22-slim

WORKDIR /app

RUN groupadd -g 1001 app && useradd -u 1001 -g 1001 -m -s /bin/sh app

COPY package.json ./
COPY src ./src
COPY plugin ./plugin
COPY scripts ./scripts
COPY docs ./docs

RUN mkdir -p /data && chown -R 1001:1001 /app /data

USER 1001
ENV NODE_ENV=production \
    PORT=18790 \
    HOST=0.0.0.0 \
    DB_PATH=/data/usage-hub.db

EXPOSE 18790

CMD ["node", "src/server.mjs"]
