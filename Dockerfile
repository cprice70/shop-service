FROM node:22.12-slim AS build
WORKDIR /app
RUN npm install -g pnpm@10.12.1
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build && pnpm build:scripts
# Drop dev dependencies here rather than installing again in the runtime stage:
# the channel-connectors git dependency compiles itself on install, which a
# production-only install cannot do.
RUN pnpm prune --prod

FROM node:22.12-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY package.json pnpm-lock.yaml ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# One-off operator scripts (connect:walmart, reemit:orders, ...) run over `fly ssh console`,
# so they use the machine's own secrets instead of a local .env.
COPY --from=build /app/dist-scripts ./dist-scripts
COPY --from=build /app/drizzle ./drizzle
USER node
CMD ["node", "dist/web/index.js"]
