# The keeper service (`pnpm serve`): resolves due markets and, with SEED=1, keeps open ones listed.
# Build from the repository root (the keeper links ../sdk):
#   docker build -f keeper/Dockerfile -t molpha-resolver-keeper .
FROM node:22-bookworm-slim
ENV CI=1
RUN corepack enable
WORKDIR /app
COPY sdk/package.json sdk/pnpm-lock.yaml sdk/pnpm-workspace.yaml sdk/
COPY keeper/package.json keeper/pnpm-lock.yaml keeper/pnpm-workspace.yaml keeper/
RUN cd sdk && pnpm install --frozen-lockfile && cd ../keeper && pnpm install --frozen-lockfile
COPY sdk/ sdk/
COPY keeper/ keeper/
WORKDIR /app/keeper
USER node
# State (paid rounds, spend) lives on a volume; keys are mounted read-only.
ENV KEEPER_STATE=/data/keeper-state.json PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=60s --timeout=5s --start-period=120s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "--conditions=source", "--import", "tsx", "src/serve.ts"]
