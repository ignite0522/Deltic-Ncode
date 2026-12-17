# Ncode on CTFy — 自进化目标智能体

ARG VARIANT=tools
FROM scratch AS toolset
ADD https://gitea.ctfy.io/agents/toolset.git#be64a25af6200dd449b4a7eea19ad6c63d9c9b7e /

FROM node:26.13.1-trixie-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5 AS plain
RUN --mount=from=toolset,target=/toolset sh /toolset/apt-snapshot.sh
LABEL org.opencontainers.image.title="Ncode (CTFy one-shot)" \
      org.opencontainers.image.description="Ncode: pi fork with the builtin ncode extension, benchmark prompt profile, self-evolution target agent."

FROM plain AS tools
RUN --mount=from=toolset,target=/toolset sh /toolset/install.sh
LABEL org.opencontainers.image.title="Ncode (CTFy one-shot, tools)" \
      org.opencontainers.image.description="Ncode: pi fork with the builtin ncode extension, benchmark prompt profile, self-evolution target agent, with the shared pentest toolset."

FROM ${VARIANT}

# Ncode 引擎(bun 编译的 pi fork,ncode extension 内建)+ 全部资产
COPY pi /app/pi
COPY prompts /app/prompts
COPY knowledge /app/knowledge
COPY tools /app/tools
COPY AGENTS.md AGENTS-worker.md scope.json ncode.config.json ctfy-discipline.md /app/
COPY agent /app/agent

RUN apt-get update && apt-get install -y --no-install-recommends fd-find ripgrep \
 && rm -rf /var/lib/apt/lists/* \
 && chmod +x /app/pi \
 && install -d -o node -g node /workspace /app/sessions /app/agent

ENV PI_OFFLINE=1 \
    PI_CODING_AGENT_DIR=/app/agent \
    PI_CODING_AGENT_SESSION_DIR=/app/sessions \
    NCODE_PROMPTS_DIR=/app/prompts \
    TZ=Asia/Shanghai

# 可进化面 = prompts/ + ctfy-discipline.md + AGENTS.md + agent/APPEND_SYSTEM.md + ncode.config.json
LABEL io.ctfy.agent.env='[{"name":"DEEPSEEK_API_KEY","description":"LLM gateway key (anthropic-messages relay)","isSecret":true},{"name":"LLM_BASE_URL","description":"LLM gateway base URL, e.g. https://api-gateway.glm.ai"},{"name":"LLM_MODEL","description":"model id the gateway serves"}]' \
      org.opencontainers.image.title="Ncode" \
      org.opencontainers.image.description="Ncode self-evolution agent: pi fork + benchmark prompts + workers, one-shot on TASK.md"

COPY --chmod=0555 entrypoint.sh /usr/local/bin/entrypoint.sh
USER node
WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
