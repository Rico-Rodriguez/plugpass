# Plugpass as a listed MCP server (Glama and any other directory or
# host that builds from a Dockerfile): this image builds Plugpass and
# starts it in serve mode, so an introspection pass (initialize,
# tools/list, resources/list, prompts/list) gets real answers and the
# check_server tool is live.
#
# Since 0.1.7 Plugpass has a real server mode (`plugpass serve`, stdio
# JSON-RPC, zero runtime dependencies), which is what the CMD below
# runs. Before 0.1.7 Plugpass was a checker CLI only: it took its
# target from argv, never read MCP from stdin, and could not answer
# introspection at all.

FROM node:20-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
# devDependencies are required: the build is `tsc` (typescript is a devDep).
# Plugpass has zero runtime dependencies.
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:20-slim
WORKDIR /app
ENV NODE_ENV=production
# Zero runtime dependencies: the compiled dist/ runs on plain Node >= 20
# (node: builtins + global fetch only), so no node_modules are copied.
COPY package.json ./
COPY --from=build /app/dist ./dist
# Serve mode: stdout carries JSON-RPC only, logging goes to stderr.
CMD ["node", "dist/cli.js", "serve"]
