# The game client as a static site. Build from the repository root:
#   docker build -f apps/client/Dockerfile -t faultline-client .
# The server addresses are built in. Leave them unset for a site with solo play only.
FROM node:22-alpine AS build
WORKDIR /repo
ARG VITE_API_URL
ARG VITE_RELAY_URL
ARG VITE_BUILD_CHANNEL=playtest
ARG VITE_BUILD_REF
COPY . .
RUN corepack enable && pnpm install --frozen-lockfile && pnpm --filter @faultline/client build

FROM caddy:2-alpine
COPY apps/client/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /repo/apps/client/dist /srv
