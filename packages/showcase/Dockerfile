FROM --platform=$BUILDPLATFORM oven/bun:1.4.2 AS build
WORKDIR /app
COPY package.json bun.lock tsconfig.json ./
COPY packages/nessi/package.json packages/nessi/
COPY packages/showcase/package.json packages/showcase/
RUN bun install --frozen-lockfile --ignore-scripts
COPY packages/nessi/src packages/nessi/src
COPY packages/showcase packages/showcase
WORKDIR /app/packages/showcase
RUN mkdir /data && bun --bun run build && bun build server/index.ts --target=bun --outdir=/app/server

FROM oven/bun:1.4.2
WORKDIR /app
COPY --from=build /app/packages/showcase/dist ./dist
COPY --from=build /app/server ./server
COPY --from=build --chown=bun:bun /data /data
USER bun
ENV HOST=0.0.0.0 QUOTA_DB=/data/quota.sqlite
EXPOSE 3988
ENTRYPOINT ["bun", "--no-env-file", "server/index.js"]
