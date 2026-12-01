# Image de production du serveur ISD (API + temps réel).
# Node 22 (pdfjs-dist ≥ 6 exige Node ≥ 22.13 ; Node 20 n'est plus maintenu).
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
# --omit=optional : pas de module natif @napi-rs/canvas (pdfjs n'en a pas besoin pour lire le texte).
RUN npm ci --omit=dev --omit=optional && npm cache clean --force
COPY . .
USER node
EXPOSE 5000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:5000/api/health || exit 1
CMD ["node", "server.js"]
