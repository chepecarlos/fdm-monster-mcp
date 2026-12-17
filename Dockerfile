FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
# package-lock.json fijo: builds reproducibles (el SDK de MCP no cambia solo)
RUN npm ci --omit=dev
COPY index.js ./
COPY src ./src
ENV NODE_ENV=production
USER node
EXPOSE 3002 3003
CMD ["node", "index.js"]
