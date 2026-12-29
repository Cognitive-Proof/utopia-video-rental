# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8080
COPY --from=build /app/node_modules ./node_modules
COPY package.json tsconfig.json server.ts ./
COPY src ./src
COPY public ./public
COPY vocab ./vocab
COPY config ./config
USER node
EXPOSE 8080
CMD ["node_modules/.bin/tsx", "server.ts"]
