FROM node:24-slim

# ffmpeg is only used by the worker (video concat / last-frame), but one image for
# both processes is simpler than two and the API just never calls it.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
RUN mkdir -p /app/data/uploads /app/output && chown -R node:node /app/data /app/output

USER node
EXPOSE 8000
# Node runs the TypeScript directly (type stripping) — no build step.
CMD ["node", "src/server.ts"]
