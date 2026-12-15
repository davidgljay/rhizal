# Rhizal application image.
#
# Built once (on deploy, by `docker compose up --build`) instead of running
# `yarn install` every time the container starts. The runtime image holds only
# production dependencies from the lockfile, runs as the unprivileged `node`
# user, and has no access to signal-cli's data directory or to the repo.

FROM node:24-bookworm-slim AS build
WORKDIR /usr/src/app
COPY package.json yarn.lock ./
RUN yarn install --frozen-lockfile --non-interactive
COPY src ./src
COPY scripts_config ./scripts_config
RUN yarn build

FROM node:24-bookworm-slim AS deps
WORKDIR /usr/src/app
COPY package.json yarn.lock ./
RUN yarn install --frozen-lockfile --production --non-interactive --ignore-scripts \
    && yarn cache clean

FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /usr/src/app
COPY --from=deps /usr/src/app/node_modules ./node_modules
COPY --from=build /usr/src/app/dist ./dist
COPY package.json ./
# Scripts are baked in as a default; compose mounts ./scripts_config read-only
# over this so `yarn script-sync` picks up edits without a rebuild.
COPY scripts_config ./scripts_config
USER node
CMD ["node", "dist/app.js"]
