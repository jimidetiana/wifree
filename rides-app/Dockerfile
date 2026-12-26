FROM node:24-alpine
WORKDIR /app
COPY --chown=node:node server.js ./
COPY --chown=node:node public/ ./public/
USER node
EXPOSE 4188
CMD ["node", "server.js"]
