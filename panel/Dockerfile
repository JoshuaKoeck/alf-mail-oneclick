# The mail panel: one Node file and three static files, no dependencies.
FROM node:22-alpine
WORKDIR /app
COPY server.js ./
COPY ui ./ui
RUN mkdir -p /data && chown node:node /data
USER node
ENV NODE_ENV=production DATA_DIR=/data
EXPOSE 3000
CMD ["node", "server.js"]
