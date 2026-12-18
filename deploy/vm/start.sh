#!/bin/sh
# Starts the virtual screen, a password-protected view of it (noVNC on 6080), then the app.
set -e
rm -f /tmp/.X99-lock
Xvfb :99 -screen 0 1280x900x24 -nolisten tcp &
sleep 1

# Google Chrome has no Linux ARM build (free ARM servers): fall back to Chromium there.
if [ ! -x /usr/bin/google-chrome ] && [ -x /usr/bin/chromium ]; then export NAUKRI_CHROME_PATH=/usr/bin/chromium; fi

if [ -z "$VNC_PASSWORD" ]; then
  echo "VNC_PASSWORD is not set: the remote screen is disabled." >&2
else
  x11vnc -storepasswd "$VNC_PASSWORD" /tmp/vncpass >/dev/null 2>&1
  x11vnc -display :99 -rfbauth /tmp/vncpass -forever -shared -localhost -quiet &
  websockify --web /usr/share/novnc 6080 localhost:5900 &
fi

exec npm start
