# Deploy: pages on Vercel, server on Render

The browser talks only to the Vercel address. Vercel passes `/api/...` on to Render (see `vercel.json`), so no CORS is needed and the session cookie stays `SameSite=Strict`.

Do the steps in this order, because each platform needs the other one's address.

## 1. Vercel

Import the GitHub repository, branch `main`.

| Setting | Value |
|---|---|
| Root Directory | leave empty (the repository root) |
| Framework Preset | Vite |
| Install Command | `npm ci --ignore-scripts` |
| Build Command | `npm run build` |
| Output Directory | `client/dist` |
| Environment variables | none |

`vercel.json` sets the same commands. Note the production address, for example `https://your-project.vercel.app`. Sign-in does not work yet.

## 2. Render

A persistent disk needs a paid instance. In the dashboard choose **New > Blueprint** and pick the repository. `render.yaml` creates one web service with a 1 GB disk.

| Setting | Value |
|---|---|
| Runtime | Node |
| Build Command | `npm ci --omit=dev --ignore-scripts` |
| Start Command | `node server/index.js` |
| Health Check Path | `/api/health` |
| Disk | mounted at `/var/data`, 1 GB |

| Variable | Value |
|---|---|
| `NODE_VERSION` | `22` |
| `NODE_ENV` | `production` |
| `DATA_DIR` | `/var/data/gst-invoicing` |
| `TRUST_PROXY` | `true` |
| `MAIL_DOMAIN` | `gstinvoice.learniq.study` |
| `APP_URL` | the Vercel address from step 1, without a slash at the end |
| `RESEND_API_KEY` | your key, typed only into Render |

Do not set `PORT` (Render sets it), `ADMIN_*` or `LOAD_SAMPLE_DATA`. `ALLOW_SIGN_UP=false` stops strangers from creating accounts, after you have made yours.

The database is a folder, not one file: `accounts.db` plus `books/<account>/`. That is why the setting is `DATA_DIR`.

## 3. Connect them

In `vercel.json` replace `https://replace-with-your-render-url.invalid` with the address of the Render service. Commit and push. Both platforms deploy again.

## 4. Check the live site

1. `https://YOUR-VERCEL-ADDRESS/api/health` shows `"status":"ok"`.
2. Sign up, sign out, sign in with the emailed code. `123456` must be refused.
3. Use **Forgot password?**. The link must start with the Vercel address.
4. Reload the page on `/invoices`.
5. Make an invoice, open its PDF, then redeploy on Render. The invoice must still be there.
6. Rate limits use the visitor's address. Set `LOG_CLIENT_IP=true` on Render, sign in once and read the log. If `ip` is not your own public address, raise `PROXY_HOPS` by one and look again. Then remove `LOG_CLIENT_IP`.
7. If you use backups, download one and restore it through the Vercel address.

## Move your local data to Render

This copies every account and record. Do it before anyone signs up online, or their accounts stay behind in the old folder.

1. Stop the app on your computer (Ctrl+C) and copy the `data` folder somewhere safe.
2. Add your SSH key in Render, then copy the service's SSH address from its **Connect** menu.
3. From the project folder:

   ```
   scp -s -r data YOUR_SERVICE@ssh.YOUR_REGION.render.com:/var/data/imported
   ```

4. Change `DATA_DIR` to `/var/data/imported` in **both** places: in `render.yaml` (commit and push) and in the Render dashboard. If only the dashboard changes, a later Blueprint sync puts the old value back and the app opens the empty folder. Nothing is overwritten.
5. Sign in. The database is upgraded automatically at the first start.

The folder holds password hashes and business records. Never put it on GitHub.

## Backups

Each account can download its own backup under **Settings, Backup**. Render also takes a daily snapshot of the disk. For a copy of everything, use `scp -s -r` in the other direction while nobody is working.

## Limits of this setup

- A service with a disk runs as one instance, and a deploy stops it for a short time.
- Vercel preview addresses cannot sign in: only `APP_URL` is accepted.
