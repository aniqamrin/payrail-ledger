FROM node:24-alpine

WORKDIR /app

COPY package.json tsconfig.json openapi.yaml ./
COPY src ./src
COPY sql ./sql
COPY tests ./tests

RUN addgroup -S payrail && adduser -S payrail -G payrail \
  && mkdir -p /data \
  && chown -R payrail:payrail /app /data

USER payrail

ENV PORT=8080
ENV PAYRAIL_DB_PATH=/data/payrail.db

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/index.ts"]
