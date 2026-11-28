FROM node:22-alpine

WORKDIR /app

# Instala apenas dependências de produção com cache otimizado
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Copia código-fonte da aplicação e assets PWA
COPY src ./src
COPY public ./public
COPY scripts ./scripts

# Diretório padrão para montagem de Volume Persistente do SQLite em nuvem
RUN mkdir -p /data && chown -R node:node /data /app

ENV NODE_ENV=production
ENV PORT=3000
ENV DB_DIR=/data

USER node
EXPOSE 3000

CMD ["node", "--no-warnings", "src/server.js"]
