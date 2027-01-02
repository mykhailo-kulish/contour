# contour-engine — one Node.js 22.x service (Technology Radar: Invest) serving
# the Web UI (Contour Console) and the MCP tools (Contour MCP Server) over one
# core. Multi-stage: build UI + server, then a lean runtime image.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install
COPY tsconfig.json vite.config.js ./
COPY src ./src
RUN npm run build:ui && npm run build:server

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app

# Amazon RDS/Aurora with IAM auth (CONTOUR_DB_IAM_AUTH=1): src/core/db.ts shells out to
# `aws rds generate-db-auth-token`, so the AWS CLI must be in the image. In EKS it picks up
# credentials from IRSA / Pod Identity. The RDS CA bundle lets TLS be verified: set
# CONTOUR_DB_CA=1 at deploy time and NODE_EXTRA_CA_CERTS (below) supplies the trust anchors.
RUN apk add --no-cache aws-cli ca-certificates \
    && wget -q -O /etc/ssl/rds-global-bundle.pem https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem \
    && test -s /etc/ssl/rds-global-bundle.pem
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/rds-global-bundle.pem

COPY package.json package-lock.json* ./
RUN npm install --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
# The default example model, loaded on first start (src/core/sample.ts).
COPY sample ./sample
USER node
EXPOSE 8000
# Schema is applied at startup (CONTOUR_AUTO_MIGRATE defaults on).
CMD ["node", "dist/server/main.js"]
