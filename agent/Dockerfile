# Deltic-Ncode on CTFy — self-evolution target agent
# Official CTFy pi-tools base, pinned by digest. It already contains Node and
# the shared command-line toolset, so candidates rebuild in seconds rather than
# reinstalling the toolset on every iteration.
FROM registry.ctfy.io/agents/01a21718-5e1d-7bcc-9cc9-840b7e2eaf59/pi-tools@sha256:f7c63ffd8a6036f32021786872d4e95aa6e2a70145a77074c92fdea2b939ecd4

USER root
COPY pi /app/pi
COPY prompts /app/prompts
COPY knowledge /app/knowledge
COPY tools /app/tools
COPY AGENTS.md AGENTS-worker.md scope.json ncode.config.json ctfy-discipline.md /app/
COPY agent /app/agent

RUN chmod +x /app/pi \
 && install -d -o node -g node /workspace /app/sessions /app/agent

ENV PI_OFFLINE=1 \
    PI_CODING_AGENT_DIR=/app/agent \
    PI_CODING_AGENT_SESSION_DIR=/app/sessions \
    NCODE_PROMPTS_DIR=/app/prompts \
    TZ=Asia/Shanghai

LABEL io.ctfy.agent.env='[{"name":"DEEPSEEK_API_KEY","description":"LLM gateway key (anthropic-messages relay)","isSecret":true},{"name":"LLM_BASE_URL","description":"LLM gateway base URL, e.g. https://api-gateway.glm.ai"},{"name":"LLM_MODEL","description":"model id the gateway serves"}]' \
      org.opencontainers.image.title="Deltic-Ncode" \
      org.opencontainers.image.description="Deltic-Ncode self-evolution agent: Ncode engine and CTFy prompt profile, one-shot on TASK.md"

COPY --chmod=0555 entrypoint.sh /usr/local/bin/entrypoint.sh
USER node
WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
