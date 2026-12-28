FROM mcr.microsoft.com/playwright:v1.66.1-noble

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY tsconfig.json rules.config.json ./
COPY src ./src
COPY public ./public
COPY scripts ./scripts

RUN npm run build-fixtures

ENV PORT=3000
EXPOSE 3000

CMD ["npm", "start"]
