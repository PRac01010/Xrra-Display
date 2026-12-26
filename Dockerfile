FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
COPY packages/core/package.json packages/core/
COPY apps/web/package.json apps/web/
COPY apps/desktop/package.json apps/desktop/
COPY server/package.json server/
RUN ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --workspace @xrra/core --workspace @xrra/web --workspace @xrra/server --include-workspace-root
COPY packages/core packages/core
COPY apps/web apps/web
COPY server server
RUN npm run build -w @xrra/web && npm run build -w @xrra/server

FROM node:22-alpine
ENV NODE_ENV=production PORT=8080 WEB_DIR=/app/web
WORKDIR /app
COPY --from=build /app/server/dist/main.mjs ./
COPY --from=build /app/apps/web/dist ./web
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "main.mjs"]
