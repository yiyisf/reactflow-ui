# CMASTER MCP 服务（设计 12.1）：Node.js 22 LTS，非 root 运行，只装生产依赖。
# 基础镜像在内部镜像仓库里按摘要固定（把下面的标签换成 @sha256:...），升级时走依赖评审。
ARG NODE_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY public ./public
COPY migrations ./migrations
USER node
# 8080 对外（经网关）；8081 内部接口（只在内网，网关不转发）；8082 系统账号入口（SYSTEM_MCP_ENABLED=1 时监听，只放行网关）
EXPOSE 8080 8081 8082
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.CMASTER_MCP_INTERNAL_PORT||8081)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
# otel.js 在没有配置 OTEL_EXPORTER_OTLP_ENDPOINT 时什么也不做
CMD ["node", "--import", "./dist/otel.js", "dist/index.js"]
