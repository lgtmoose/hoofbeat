FROM node:24-slim AS build
WORKDIR /src
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY server/package.json server/
COPY patches patches
RUN pnpm install --frozen-lockfile --prod --filter @hoofbeat/server
COPY server/src server/src

FROM node:24-slim
ENV NODE_ENV=production HOOFBEAT_DATA=/data
WORKDIR /app
COPY --from=build /src/node_modules node_modules
COPY --from=build /src/server server
COPY LICENSE ./
ARG VERSION=development
ENV HOOFBEAT_VERSION=$VERSION
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 4417
HEALTHCHECK --start-period=30s CMD ["node", "-e", "fetch(`http://localhost:${process.env.PORT || 4417}/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "server/src/main.ts"]
