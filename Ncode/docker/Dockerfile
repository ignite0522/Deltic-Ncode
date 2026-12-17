# 应用镜像：FROM ncode-data:latest（knowledge/tools/skills/PostgreSQL 大层，变更率低）。
# 这里只 COPY 常变的小层（pi/侧车/提示词/配置）；base 不存在时由 build_hosted_image.py 先行构建。
FROM ncode-data:latest

ENV PI_CODING_AGENT_DIR=/app/agent \
    PI_CODING_AGENT_SESSION_DIR=/app/sessions \
    PI_OFFLINE=1

COPY pi /app/pi
COPY claude /app/claude
COPY photon_rs_bg.wasm /app/
COPY ncode-tunnel /app/ncode-tunnel/
COPY entrypoint.sh /app/entrypoint.sh
COPY logfilter.py /app/logfilter.py
COPY prompts /app/prompts
COPY platform_prompt.md /app/platform_prompt.md
COPY BUILD-INFO /app/BUILD-INFO
COPY agent/ /app/agent/
COPY ncode.config.json /app/ncode.config.json
COPY AGENTS.md AGENTS-worker.md scope.json /app/
RUN sed -i 's/\r$//' /app/entrypoint.sh /app/logfilter.py \
    && chmod +x /app/pi /app/claude/claude /app/entrypoint.sh /app/tools/nuclei/nuclei \
    && ln -sf /app/claude/claude /usr/local/bin/claude \
    && ln -sf /app/tools/nuclei/nuclei /usr/local/bin/nuclei \
    && mkdir -p /app/sessions /app/ncode-briefs \
    && ln -sf /opt/jdk8/bin/java /usr/local/bin/java8 \
    && ln -sf /opt/jdk8/bin/javac /usr/local/bin/javac8 \
    && ln -sf /usr/lib/jvm/java-11-openjdk-amd64/bin/java /usr/local/bin/java11 \
    && ln -sf /usr/lib/jvm/java-11-openjdk-amd64/bin/javac /usr/local/bin/javac11 \
    && printf '#!/bin/sh\nexec /opt/jdk8/bin/java -jar /app/tools/java/ysoserial.jar "$@"\n' > /usr/local/bin/ysoserial \
    && printf '#!/bin/sh\ncd /app/tools/java && exec /opt/jdk8/bin/java -jar /app/tools/java/JNDIExploit.jar "$@"\n' > /usr/local/bin/jndiexploit \
    && printf '#!/bin/sh\nexec sh /app/tools/android/jadx/bin/jadx "$@"\n' > /usr/local/bin/jadx \
    && printf '#!/bin/sh\nexec sh /app/tools/android/dex2jar/d2j-dex2jar.sh "$@"\n' > /usr/local/bin/dex2jar \
    && printf '#!/bin/sh\nexec java11 -jar /app/tools/android/apktool/apktool_3.0.3.jar "$@"\n' > /usr/local/bin/apktool \
    && printf '#!/bin/sh\nexec mono /app/tools/dotnet/dnspy/dnSpy.Console.exe "$@"\n' > /usr/local/bin/dnspy \
    && printf '#!/bin/sh\nexec mono /app/tools/dotnet/de4dot/de4dot.exe "$@"\n' > /usr/local/bin/de4dot \
    && printf '#!/bin/sh\nexec mono /app/tools/dotnet/ysoserial.net/ysoserial.exe "$@"\n' > /usr/local/bin/ysoserial-net \
    && printf '#!/bin/sh\ncd /app/tools/php/phpggc && exec php -d phar.readonly=0 ./phpggc "$@"\n' > /usr/local/bin/phpggc \
    && printf '#!/bin/sh\nexec env PYTHONPATH=/app/tools/php/php-closure/src python3 -m closure.cli "$@"\n' > /usr/local/bin/php-closure \
    && chmod +x /app/tools/bkcrack/bkcrack /usr/local/bin/ysoserial /usr/local/bin/jndiexploit /usr/local/bin/jadx /usr/local/bin/apktool /usr/local/bin/dnspy /usr/local/bin/de4dot /usr/local/bin/ysoserial-net /usr/local/bin/phpggc /usr/local/bin/php-closure \
    && ln -sf /app/tools/bkcrack/bkcrack /usr/local/bin/bkcrack
ENTRYPOINT ["/app/entrypoint.sh"]
