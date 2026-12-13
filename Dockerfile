FROM node:22-alpine

RUN apk add --no-cache tzdata

WORKDIR /app

ENV NODE_ENV=production \
    PORT=7000 \
    TZ=Europe/Budapest

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --chown=node:node server.js ./
COPY --chown=node:node src ./src
COPY --chown=node:node public ./public
COPY --chown=node:node scripts ./scripts

# NetMozi fiókok helye (a /configure oldalról mentve).  A compose.yaml
# névvel ellátott kötettel teszi tartóssá.
RUN mkdir -p /app/config && chown node:node /app/config && chmod 700 /app/config

ARG GIT_COMMIT=unknown
ENV BUILD_COMMIT=$GIT_COMMIT
LABEL org.opencontainers.image.revision=$GIT_COMMIT

USER node

EXPOSE 7000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||7000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
