FROM apify/actor-node-playwright-chrome:24-1.65.1

COPY --chown=myuser:myuser package*.json ./

RUN npm --quiet set progress=false \
    && npm install --omit=dev \
    && node -e "import('impit').then((m) => console.log('impit OK:', Object.keys(m)))" \
    && node -e "import('playwright-core').then((m) => console.log('playwright OK:', typeof m.chromium))" \
    && echo "Installed NPM packages:" \
    && (npm list --omit=dev --all || true) \
    && echo "Node.js version:" \
    && node --version \
    && rm -rf ~/.npm

COPY --chown=myuser:myuser . ./

ENV APIFY_LOG_LEVEL=INFO

CMD npm start --silent
