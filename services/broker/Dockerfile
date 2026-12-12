# Pinned patched Node 22 per INFRA.md (no external runtime dependencies).
FROM node:22.23.4-slim

WORKDIR /app
COPY package.json ./
COPY src ./src

ENV NODE_ENV=production
ENV PORT=8080

USER node
EXPOSE 8080

CMD ["node", "--experimental-strip-types", "src/index.ts"]
