FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && mkdir /data && chown node:node /data
COPY activecampaign.mjs delivery-audit.mjs server.mjs ./
USER node
CMD ["node", "server.mjs"]
