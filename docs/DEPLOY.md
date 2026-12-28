# Deploy: pages on Vercel, server on Render

The browser talks only to the Vercel address. Vercel passes `/api/...` on to Render (see `vercel.json`), so no CORS is needed and the session cookie stays `SameSite=Strict`.

Do the steps in this order, because each platform needs the other one's address.

Sections 1 to 4 describe the default setup, with SQLite files on a Render disk. For Turso, read [Turso mode](#turso-mode) first.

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

## Turso mode

**Status:** checked against disposable Turso Cloud databases from one Windows computer. It has not been deployed to a host, and `render.yaml` and `compose.yaml` hold no Turso settings. `render.yaml` and Vercel build the `main` branch.

### Capacity

The free plan allowed 100 databases when this was written; check [Turso's pricing](https://turso.tech/pricing).

| Use | Databases |
|---|---|
| Central (logins) | 1 |
| Safety journal | 1 |
| Each business | 1 |
| Restoring | At least 1 empty one. The replaced database is held for 7 days |
| Lost business database | 1 empty one. The old one stays set aside |
| Point-in-time copy | 1 each |

Keep more than 5 empty databases: the server warns at 5 or fewer. See the count with `recovery status`.

### Settings

| Name | Value |
|---|---|
| `DB_DRIVER` | `turso` |
| `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | Central database |
| `TURSO_JOURNAL_URL`, `TURSO_JOURNAL_TOKEN` | A separate database for the journal |
| `TURSO_TOKEN_KEY` | 64 hex characters. Encrypts the stored tokens of the business databases |
| `RECOVERY_KEY` | 32 random bytes in base64. Signs the journal and encrypts backups |
| `RECOVERY_EMAIL` | Optional. Gets a record of each deleted account |

The other settings (`NODE_ENV`, `APP_URL`, `RESEND_API_KEY`, `MAIL_DOMAIN`, `TRUST_PROXY`) stay as in section 2. Node.js 22.9 or newer is needed. Use a token made for one database, never a group or organization token. Do not put any of these in `VITE_` variables.

### Make the two keys

Run each line once:

```
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

The first is `TURSO_TOKEN_KEY`, the second `RECOVERY_KEY`. Save them before you use them, as described under **Keep the two keys** in [RECOVERY.md](RECOVERY.md).

### First deployment

1. Run `npm test`, `npm run build` and `node scripts/backup-drill.js`.
2. Make new, empty databases: central, journal, and the business databases. Make one token for each.
3. Write a settings file **outside the project** with the settings above, plus `BOOK_1_URL`, `BOOK_1_TOKEN`, `BOOK_2_URL`, `BOOK_2_TOKEN` and so on. The next step needs the journal settings and `RECOVERY_KEY` too.
4. Register the business databases: `node --env-file=<file> scripts/add-database-slots.js`.
5. Type the settings into the host, without the `BOOK_` ones. Run one server only.
6. Deploy, then do the checks in section 4. In check 5 the invoice is kept in Turso, not on a disk.
7. Make a backup with `recovery backup`, open one file with `recovery check`, and only then schedule backups.

### Existing local data

There is no tool that moves accounts from local files to Turso. Uploading a downloaded `.db` file in **Settings** restores one business into a new account, but moving from local files to Turso this way has not been tested. Keep the `data` folder.

### Upgrades and going back

The app upgrades a database when it first opens it, and so does the recovery tool. Turso databases get **no automatic copy**. Before an update:

1. Make a backup set with the version that is running now.
2. Stop the server, then update and start it.

An older version of the app refuses an upgraded database. Going back means restoring the earlier backup into new databases with the older version, and everything entered since is lost. With local files, the copies are in `before-migration/`. This rollback has not been rehearsed.

### Backup and recovery requirements

- Both keys stored away from the server.
- A computer that runs `recovery backup` every day, with its own settings file. Turso's point-in-time restore is not a replacement.
- At least one empty database kept for restores.
- **Scheduled backups are not operational** until the Windows task is installed and a run is seen to succeed.
- **`restore-copy` is unverified.**
- With 20 or 50 people saving for one business at once, many are told the app is busy.

All limits are listed in [RECOVERY.md](RECOVERY.md).

## Limits of this setup

- A service with a disk runs as one instance, and a deploy stops it for a short time.
- Vercel preview addresses cannot sign in: only `APP_URL` is accepted.
