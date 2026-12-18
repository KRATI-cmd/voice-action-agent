# Cloud-VM image: the app plus real Chrome on a virtual screen (Xvfb), so Naukri search and apply work with no PC.
# A noVNC web view of that screen lets you sign in to Naukri once from any browser, including your phone.
FROM node:22-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends \
      wget gnupg ca-certificates xvfb x11vnc novnc websockify fonts-liberation fonts-noto-color-emoji tini \
    && if [ "$(dpkg --print-architecture)" = "amd64" ]; then \
         wget -qO- https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor -o /usr/share/keyrings/google-chrome.gpg \
         && echo "deb [arch=amd64 signed-by=/usr/share/keyrings/google-chrome.gpg] http://dl.google.com/linux/chrome/deb/ stable main" > /etc/apt/sources.list.d/google-chrome.list \
         && apt-get update && apt-get install -y --no-install-recommends google-chrome-stable; \
       else \
         apt-get install -y --no-install-recommends chromium; \
       fi \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY web/package*.json web/
RUN cd web && npm ci
COPY web web
RUN cd web && npm run build

COPY server/package*.json server/
RUN cd server && npm ci
COPY server server
COPY deploy/vm/start.sh /start.sh
RUN chmod +x /start.sh

WORKDIR /app/server
ENV NODE_ENV=production DISPLAY=:99 NAUKRI_NO_SANDBOX=1 NAUKRI_REMOTE_LOGIN=1 JOB_SOURCE=naukri
EXPOSE 3001 6080
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/start.sh"]
