FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN apk add --no-cache openssl ca-certificates && npm ci --omit=dev && mkdir /data /smtp-trust && chown node:node /data /smtp-trust
COPY activecampaign.mjs delivery-audit.mjs server.mjs ./
USER node
CMD ["node", "server.mjs"]
