# 9rkeys-gateway — zero-dependency Node
FROM node:22-alpine

ARG VERSION=0.2.0
LABEL org.opencontainers.image.title="9rkeys-gateway" \
      org.opencontainers.image.version="${VERSION}"

WORKDIR /app
COPY src ./src
COPY public ./public
COPY schema.sql ./

# data/ is a volume; the DB and its WAL live there
RUN mkdir -p /app/data

ENV NODE_ENV=production
EXPOSE 9100

# node:sqlite emits an experimental warning; silence just that one
ENV NODE_NO_WARNINGS=0
CMD ["node", "src/server.mjs"]
