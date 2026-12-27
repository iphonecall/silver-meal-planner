# 银发助餐点规划师 — 容器镜像
# 官方镜像：node:20-alpine（Node ≥18 即可；本项目用 ESM + Express 4）
FROM node:20-alpine

WORKDIR /app

# 先装依赖（利用缓存层）
COPY package*.json ./
RUN npm ci --omit=dev || npm install --omit=dev

# 拷贝源码
COPY . .

ENV PORT=3000 NODE_ENV=production

EXPOSE 3000

# 启动
CMD ["node", "src/server.js"]

# ------------------------------------------------------------
# 用法：
#   docker build -t silver-meal-planner .
#   docker run -d --name smp -p 3000:3000 --env-file .env silver-meal-planner
#   （不填任何 Key 也能跑：自动进入演示模式，页面黄条标「预演数据」）
#   日志：容器内 /app/logs/calls.log（可挂载 -v $(pwd)/logs:/app/logs）
# ------------------------------------------------------------