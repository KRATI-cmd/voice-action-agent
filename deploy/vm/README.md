# Cloud VM setup (Naukri search and apply with no PC)

This runs the app plus real Chrome on a virtual screen on a small rented Linux server. You sign in to Naukri once
through a password-protected view of that screen, then use the app from your phone as normal.

**Before you start.** Naukri may refuse sign-ins from cloud addresses or ask for an OTP/captcha. The agent stops at
those and never works around them. Automating applications through your account may go against Naukri's terms.

## 1. Rent a VM
- Ubuntu 22.04 or 24.04, at least **2 GB RAM** (4 GB is safer), 20 GB disk. Both x86_64 and ARM work: on ARM the image uses Chromium instead of Chrome, which Naukri may treat differently.
- Open ports **80** and **443** in the provider's firewall. Note the VM's public IP.

## 2. Get a domain
The microphone needs https, and https needs a name. A free subdomain works: create one at duckdns.org and point it
at the VM's IP. Wait a few minutes for it to resolve.

## 3. Install on the VM
```bash
curl -fsSL https://get.docker.com | sh
git clone https://github.com/KRATI-cmd/voice-action-agent.git
cd voice-action-agent && git checkout stage
cd deploy/vm
cp .env.example .env && nano .env        # fill in every value
docker compose up -d --build              # the first build takes several minutes
```
Make the screen password hash with `docker run --rm caddy:2 caddy hash-password --plaintext 'YOUR_PASSWORD'` and paste
the result into `SCREEN_PASS_HASH`. In `.env` wrap the hash in single quotes, e.g. `SCREEN_PASS_HASH='$2a$14$...'`, so the `$` signs are kept.

## 4. Sign in to Naukri (once)
1. On your phone open `https://YOUR_DOMAIN/?key=YOUR_APP_ACCESS_KEY`, then Jobs → **Connect Naukri**.
2. Open `https://YOUR_DOMAIN/screen/vnc.html` in a second tab. Log in with the screen user and password, then the VNC password.
3. In that view, sign in to Naukri (OTP goes to your phone as usual). The window closes by itself when you're signed in.
The sign-in is stored in a Docker volume and survives restarts and updates.

## 5. Use it
Search jobs, tap **Apply** on a job, confirm. Chrome does the click on the virtual screen. If Naukri shows a check,
open `/screen/vnc.html` to see it.

## Updating
```bash
cd ~/voice-action-agent && git pull && cd deploy/vm && docker compose up -d --build
```

## Security notes
- `APP_ACCESS_KEY` protects the app, the screen password protects the remote screen: set both and make them different.
- Anyone who reaches the remote screen can use your signed-in Naukri session. Keep its password strong.
- Stop the remote screen when not needed: `docker compose exec app pkill websockify`.
