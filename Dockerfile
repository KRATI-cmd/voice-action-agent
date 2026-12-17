# One image: builds the React page, then runs the API server, which also serves that page.
FROM node:22-slim
WORKDIR /app

COPY web/package*.json web/
RUN cd web && npm ci
COPY web web
RUN cd web && npm run build

COPY server/package*.json server/
RUN cd server && npm ci
COPY server server

WORKDIR /app/server
ENV NODE_ENV=production
# Railway provides PORT; the server reads it.
CMD ["npm", "start"]
