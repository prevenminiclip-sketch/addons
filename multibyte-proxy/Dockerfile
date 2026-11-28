FROM node:20-alpine AS builder
WORKDIR /app
COPY multibyte-proxy/package*.json multibyte-proxy/tsconfig.json ./
COPY multibyte-proxy/src ./src
RUN npm install && npm run build

FROM node:20-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8888

COPY --from=builder /app/dist ./dist

EXPOSE 8888

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8888/health || exit 1

CMD ["node", "dist/server.js"]
