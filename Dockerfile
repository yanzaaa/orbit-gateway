FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production ORBIT_HOST=0.0.0.0 ORBIT_DB_PATH=/data/orbit-gateway.sqlite
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY *.mjs ./
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8787
CMD ["node", "server.mjs"]
