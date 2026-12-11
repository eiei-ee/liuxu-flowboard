FROM node:24-alpine
WORKDIR /app
COPY --chown=node:node package.json ./
COPY --chown=node:node public public
COPY --chown=node:node server server
RUN mkdir -p /app/data && chown node:node /app/data
USER node
ENV HOST=0.0.0.0 PORT=8743 FLOW_AUTH=1 FLOW_DEMO=0
EXPOSE 8743
VOLUME ["/app/data"]
CMD ["node", "server/local.mjs"]
