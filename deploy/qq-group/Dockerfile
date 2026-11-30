# Build context expects package.json, src/, and node_modules/ws (or run npm ci in a builder stage).
FROM node:24-slim

WORKDIR /app

COPY package.json ./package.json
COPY src/qq-group ./src/qq-group
COPY src/automation ./src/automation
COPY src/ucas.mjs src/schedule.mjs src/sign-url.mjs ./src/
COPY src/qq/backend-schedule-service.mjs src/qq/backend-sign-service.mjs src/qq/client.mjs src/qq/gateway.mjs src/qq/inbox.mjs ./src/qq/
COPY node_modules/ws ./node_modules/ws

RUN mkdir -p /data && chown -R node:node /app /data

USER node

CMD ["node", "src/qq-group/run.mjs"]
