# GST Invoicing

A web app for a small Indian business. It makes quotations, GST invoices, credit notes and debit notes, tracks payments and refunds, and prepares the monthly figures your CA needs for GSTR-1 and GSTR-3B. It runs on your computer or on a server. Records are kept in SQLite files where the app runs, or in [Turso](https://turso.tech/) databases for a host without a permanent disk ([docs/RECOVERY.md](docs/RECOVERY.md)).

## Install

You need an internet connection for the install. Setup takes a few minutes, and no email or SMS service is needed to try the app on your own computer.

This version was installed from its ZIP and tested on Linux with Node.js 22.14, 22.24 and 24.24. The same checks for Windows and Docker run on GitHub. Their latest result is on the [Actions page](https://github.com/nikhilreddy-1011/GST-Invoicing-App/actions).

### Without Docker

1. Install [Node.js](https://nodejs.org/) version 22 (22.14 or newer). Version 24 works too; npm then prints a warning `EBADENGINE`, which you can ignore. To see your version, open a terminal and run `node -v`.
2. Download the ZIP from the [releases page](https://github.com/nikhilreddy-1011/GST-Invoicing-App/releases). Unzip the release and open a terminal in the folder that contains `package.json`.
3. Run:

   ```
   npm run setup
   npm start
   ```

4. Open <http://localhost:3000>. Keep the terminal open while you use the app. Press Ctrl+C to stop it.

To check the installed copy, run `npm run smoke`. It uses the app the way a new owner does, in a temporary folder, and prints one line for each check. It does not touch your data.

**On Windows:** right-click the ZIP and choose **Extract All** first, because the app cannot run from inside the ZIP. Then open the extracted folder, type `powershell` in its address bar and press Enter to get a terminal in the right place. If PowerShell says that running scripts is disabled, use `npm.cmd run setup` and `npm.cmd start`, or open Command Prompt (`cmd`) instead.

### With Docker

1. Install [Docker Desktop](https://www.docker.com/products/docker-desktop/) and start it.
2. Unzip the release and open a terminal in the folder that contains `compose.yaml`.
3. Run:

   ```
   docker compose up -d --build
   ```

4. Open <http://localhost:3000>. Codes for signing in appear in `docker compose logs app` until you set up email.

Stop it with `docker compose down`. Your records stay in the Docker volume.

### Try the sample business

The sample is a made-up stationery shop with a full month of invoices, credit notes, payments and dues. There are two ways to see it:

- **In the app:** choose **Sample Business** when you sign up. The records go into that account.
- **Without signing up**, on your own computer:

```
npm run sample
```

With Docker, stop the app first (`docker compose down`), then run:

```
docker compose run --rm --service-ports app node scripts/sample.js
```

The terminal shows the address, an email address and a password. Sign in with them. The 6-digit code then appears in the same terminal, in the line with `The code for`.

The sample is kept in a folder of its own, `data-sample`, so it never mixes with your real invoices. It reads no email, SMS or Turso settings and sends nothing. Delete the folder to start again with fresh records. With Docker the sample is gone when you stop it.

### First start

Choose **Sign up**. Enter your full name, email address, phone number and a password of at least 10 characters, and the password again. Then choose how to start:

| Choice | What you get |
|---|---|
| **Empty Book** (already chosen) | A book for your real business. The dashboard shows the four steps to your first invoice |
| **Sample Business** | A book with made-up customers, items, invoices, payments and notes, to look around in |

Every screen of a sample book says that it is a sample, and so does every document of the sample shop, also as a PDF. The records are examples and not real sales. They stay in the account, so do not use it for your real invoices: sign up again with another email address, or delete the sample account under **Settings, Login** and sign up again. If the sample cannot be added, your account is still complete with an empty book, and **Add sample records** on the dashboard tries again.

Your email address is always verified. The app sends a 6-digit code to it when you sign up, and again **at every sign in**. A code works for 5 minutes and only once. Until you [set up email](#send-real-email), the code appears where the app runs:

- Without Docker: in the terminal window. Look for `The code for`.
- With Docker: run `docker compose logs app` and look for `The code for`.

The app then shows a **recovery code**. Save it. It lets you choose a new password if you cannot open your email. You can make a new one at any time under **Settings, Login**.

What happens with your phone number depends on one setting:

| `SMS_PROVIDER` | At sign up | Phone number |
|---|---|---|
| not set | No SMS. The account is made after the email code | Saved and shown as **Unverified**. It does not work for sign in, so use your email address |
| `fast2sms` | A second code comes by SMS. Without it no account is made | Verified. It works for sign in |

This is the same on your own computer and on a server. New numbers must be Indian mobile numbers. See [Phone codes by SMS](#phone-codes-by-sms).

**On a server** (`NODE_ENV=production`, `TRUST_PROXY=true` or a hosting service) codes are never printed, so [set up email](#send-real-email) before the first sign up there. Or create the first account with the `ADMIN_USERNAME`, `ADMIN_EMAIL` and `ADMIN_PASSWORD` settings below.

Every code is random, and there are no fixed codes. Each account has its own private book: nobody sees the invoices of another account.

### Video

A video that shows the install and real use is **pending**. There is none yet. Its link will be here and on the **Help** page.

## Use

1. **Settings**: enter your business details. Your GSTIN decides your state, and your state decides which tax applies. If you already issued invoices this financial year, set the first invoice number here.
2. **Customers** and **Items**: add them once. Leave the GSTIN empty for customers who are not registered. **Find a code** in the item form looks up common HSN and SAC codes by a word such as `website`, `salon` or `notebook`.
3. **New invoice**: choose a customer, then type an item name to fill in its code, price and rate. The place of supply decides the tax: your own state gives CGST and SGST, any other state gives IGST.
4. **Invoice page**: open the PDF, print, send it by WhatsApp or email, edit, record a payment, or create a credit note or debit note.
5. **Quotations**: send your prices first. When the customer agrees, **Make invoice** copies everything into a new invoice.
6. **GST summary**: choose a month, quarter or financial year and download the CSV or JSON file for your CA. After the return is filed, **Lock month** keeps its figures from changing by mistake.
7. **Reports**: who owes you money and for how long, a statement for one customer, the sales register, and sales by item. Each one can be printed or downloaded as CSV.
8. **Settings, Backup**: download a backup every week and keep the file on another device.

**Settings, Activity** lists every change with its time. **Settings, Login** shows the signed-in devices and can sign out the others.

Press **Ctrl+K** anywhere to jump to a screen, an invoice or a customer. **Help** has these steps in the app.

### Correcting an invoice

| Situation | What to do |
|---|---|
| No payment or note yet, month not locked, not yet in a return | **Edit invoice**. It keeps its number, and the earlier version is kept in its history |
| Wrong customer or wrong in many ways, not yet reported | Cancel it, then use **Copy to new invoice** |
| Goods returned or price reduced | Create a credit note |
| Price or quantity charged too low | Create a debit note |

A credit note does not return money. When you have paid the customer back, record it with **Record refund**.

### Invoice numbers and dates

- The app gives the numbers itself, for example `INV/26-27/0001`. They run in order through a financial year (April to March), start again in the next one, and are never used twice. A cancelled invoice keeps its number.
- The number comes from the financial year of the invoice date. An invoice dated 31 March takes the next number of the old year, also when you make it in April.
- An invoice date cannot be in the future or in a locked month.
- If the date is before your latest invoice of that year, the app warns you, because the numbers then do not follow the dates. It saves the invoice if you go on, and notes it under **Settings, Activity**.

The app does not decide whether a backdated invoice is right. Agree with your CA how your business numbers and dates its invoices, and what to do with late ones.

### HSN and SAC codes and GST rates

The app knows a short list of codes and rates (`shared/catalogue.js`): 26 entries for goods, 63 for services, and 15 services whose rate depends on facts it does not know. The rates were read in the text of the central tax (rate) notifications, and compared on 30 December 2026 with the changes up to 1 November 2026.

| On the invoice | Meaning |
|---|---|
| **Suggested by the rate catalogue** | The code and rate are in the list. It is a suggestion: use it only if the description fits what you sell |
| **Confirmed by you**, marked with `*` | Any other code or rate. You write the reason, for example that your CA checked it. The reason is kept for good |

You can always type a code yourself and choose any rate that is allowed on the invoice date. The list is a guide and no guarantee that an invoice follows GST law. Ask your CA to confirm the code and rate of each item.

### How amounts are rounded

- Every amount is kept in whole paise.
- Tax is worked out for each line and rounded to the nearest paisa. CGST and SGST are rounded separately, so they are always equal.
- The invoice total is rounded to the nearest rupee, and the difference is shown as **Round off**. You can turn this off in Settings.

### What it does not do

- Upload to the GST portal, e-invoice IRN, e-way bills, inventory or purchases. Input tax credit is therefore not in the GSTR-3B figures.
- E-invoicing is required above ₹5 crore turnover a year. A business of that size needs another product.
- Exports, SEZ sales, e-commerce sales, reverse charge, advances received, amendments to filed returns, compensation cess and the composition scheme.
- Check HSN and SAC codes against the official list. For a code outside its short list the app checks only the form.
- The JSON file is for your CA or your own tools. It is not in the upload format of the GST portal.

GST rates change. The rates the app accepts, with their dates, are listed in `shared/gst.js`. Ask your CA to confirm the rate and code of each item, and to check the summary before you file.

### What it cannot invoice

These are **unsupported** and are blocked: real estate and construction, tobacco and pan masala (including tax on retail sale price), export and SEZ supplies, and reverse charge.

The [rate catalogue](#hsn-and-sac-codes-and-gst-rates) covers some goods and services from 22 September 2025. Restaurants, catering, goods transport, vehicle rental, tours, security guards and lawyers are among those whose rate it does not suggest. Every other rate is confirmed by hand with a reason. Such a rate is not officially verified: check it with your accountant.

## Configure

All settings are optional. Copy `.env.example` to `.env`, change it, and start the app again (with Docker: `docker compose up -d`).

| Name | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | Port the app opens on |
| `DATA_DIR` | `data` | Folder for the database (without Docker only) |
| `RESEND_API_KEY` | not set | Send all email with [Resend](https://resend.com/). Keep it secret |
| `MAIL_DOMAIN` | `gstinvoice.learniq.study` | Resend only: senders are `auth@`, `login@`, `security@` and `billing@` this domain |
| `APP_URL` | `http://localhost:3000` | Start of the password reset link. Needed on a server, with `https://` |
| `NODE_ENV` | not set | `production` never prints codes, so email has to be set up |
| `LISTEN_HOST` | this computer only | The address the app listens on. On a server it listens on every address |
| `SMS_DAILY_LIMIT` | `100` | The most SMS codes sent in one day, to limit the cost |
| `PROXY_SECRET` | not set | For a front end that passes requests on. See [docs/DEPLOY.md](docs/DEPLOY.md#rate-limits-behind-vercel-and-render) |
| `SMS_PROVIDER` | not set | `fast2sms` sends SMS codes, and every new account must then prove its phone number. Not set: phone numbers stay unverified |
| `FAST2SMS_API_KEY`, `FAST2SMS_OTP_ID` | not set | Fast2SMS key and Smart OTP template ID. Keep them secret |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD` | not set, port `587` | The mail server that sends codes and invoices |
| `MAIL_FROM` | not set | The sender, for example `GST Invoicing <billing@example.com>`. Needed with `SMTP_HOST` |
| `ADMIN_USERNAME`, `ADMIN_EMAIL`, `ADMIN_PASSWORD` | not set | Create the first account at first start instead of with **Sign up**. This email counts as confirmed |
| `ALLOW_SIGN_UP` | `true` | Set to `false` to stop new accounts |
| `NEW_ACCOUNTS_PER_CONNECTION` | `20` | The most accounts made in one hour from one internet connection |
| `NEW_ACCOUNTS_PER_DAY` | `100` | The most accounts made in one day by everyone together |
| `TRUST_PROXY` | `false` | Set to `true` behind an HTTPS proxy or on a hosting service |

The settings for Turso, automatic backups and recovery are described in [docs/RECOVERY.md](docs/RECOVERY.md).

### Limits at sign up

These limits keep strangers from filling the app with accounts, or someone's mailbox with codes. Each ends by itself, and none stops people who already have an account.

| What | Limit |
|---|---|
| New accounts | `NEW_ACCOUNTS_PER_CONNECTION` in an hour, `NEW_ACCOUNTS_PER_DAY` in a day |
| Sign-up requests from one connection | 100 in an hour |
| Emails with codes | 5 in an hour to one address, 30 from one connection |
| Tries for one code | 5 |
| Wrong sign-up codes from one connection | 50 in an hour |
| SMS codes | see [Phone codes by SMS](#phone-codes-by-sms) |

With Turso every account takes one database, so keep `NEW_ACCOUNTS_PER_DAY` well below the number of free ones.

### Send real email

With Resend, verify your domain at [resend.com](https://resend.com/), create an API key and add to `.env`:

```
RESEND_API_KEY=your_resend_api_key
MAIL_DOMAIN=gstinvoice.learniq.study
```

A mail server (SMTP) works too, and is used when there is no Resend key:

```
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_USER=billing@example.com
SMTP_PASSWORD=your-app-password
MAIL_FROM=GST Invoicing <billing@example.com>
```

Keep these lines in `.env` only. Never put the file on GitHub.

### Phone codes by SMS

The app uses [Fast2SMS Smart OTP](https://www.fast2sms.com/), which creates and checks each code. Check the current prices and rules there first: every send costs money, and an SMS template may need DLT registration, which has its own fee.

1. Create a Fast2SMS account and add credit.
2. Get a template approved: an SMS template on DLT, or a WhatsApp authentication template, whichever Fast2SMS offers your account.
3. In the dashboard open **Smart OTP**, then **OTP Template List**, then **Add OTP Template**. Copy the OTP ID.
4. Create an API key with API access switched on.
5. Put these lines in `.env`, or in the settings of your host:

```
SMS_PROVIDER=fast2sms
FAST2SMS_API_KEY=your_key
FAST2SMS_OTP_ID=your_otp_id
```

Start the app again and add your own number under **Account** to see that a message arrives.

A code works for 5 minutes. It can be sent again after 60 seconds, at most twice. One number gets at most 5 messages an hour, one account or sign up can ask for 5 and one connection for 10. The app sends at most `SMS_DAILY_LIMIT` messages a day.

### Use it from other computers

The app listens only on your own computer. To share it, put it behind a proxy that adds HTTPS and set `TRUST_PROXY=true` and `NODE_ENV=production`. Set up email first. Do not open it to a network over plain HTTP, because passwords would travel unprotected.

### Host it

Any service that runs a Dockerfile works. Set `TRUST_PROXY=true`, `NODE_ENV=production`, `APP_URL`, and the email settings. Without email nobody can sign up or sign in there, because the app does not show codes on a hosted server. SMS is optional: without it phone numbers stay unverified. Some free services block SMTP; Resend is not affected, because it sends over HTTPS. Serverless services such as Vercel are not suitable: they do not keep the database files. If strangers should not create accounts, set `ALLOW_SIGN_UP=false`. Attach a permanent disk at `/app/data`, or use Turso. The app refuses to start on a hosting service that would lose records at a restart.

To put the pages on Vercel and the server on Render, follow [docs/DEPLOY.md](docs/DEPLOY.md).

### Update

Download a backup first. Then put the new release in place of the old files and run the install command again. Docker keeps the data in a volume. Without Docker, keep the `data` folder and stop the app before you update.

From 1.5.0 the app needs Node.js 22.14 or newer; before, it stopped without a message on older versions. New accounts start with an empty book unless Sample Business is chosen. Nothing in existing accounts changes, and no database is upgraded.

From 1.4.0 a copy without Docker can be opened only on its own computer, as this page always said. Set `LISTEN_HOST` if a proxy on another computer must reach it.

Updating from 1.3.0 adds what editing, refunds and debit notes need to each account's database. Existing records are not changed. An older app refuses to open an upgraded database, so keep the backup you downloaded before the update. If your settings still have `DEMO_MODE`, `LOCAL_TEST_MODE` or `SMS_PROVIDER=mock`, remove them, or the app will not start.

Sign in no longer takes a username. Accounts made earlier sign in with their email address, and are asked for a name once. Their saved phone numbers show as **Unverified** and cannot be used to sign in until proved under **Account**. The login database is upgraded to version 7, and an older app refuses to open it.

An older account with no email address on file needs its **recovery code** to add one. Without that code, the person who runs the app checks who is asking and then runs `npm run set-email -- USERNAME_OR_PHONE EMAIL` where the data is.

From 1.2.0: every sign in now needs an emailed code, so set up email before you update a server.

From 1.1.0 or 1.0.0: accounts now need a confirmed email. The app asks for it at the next sign-in. Your invoices are not changed.

From 1.0.0: your login and invoices are moved to an account with the same username and password. Then create a recovery code under **Settings, Login**.

## Troubleshoot

| Problem | Solution |
|---|---|
| `Port 3000 is already in use` or `port is already allocated` | Set `PORT` to another number, for example 3001, and open that address |
| `Cannot connect to the Docker daemon` | Start Docker Desktop and wait until it is running |
| "The screens are not built yet" | Run `npm run build` |
| `This app needs Node.js 22.14 or newer` | Install the current version 22 from [nodejs.org](https://nodejs.org/), then close the terminal and open a new one |
| PowerShell says that running scripts is disabled | Use `npm.cmd run setup` and `npm.cmd start`, or use Command Prompt |
| `Could not read package.json` | The terminal is in the wrong folder. Go to the folder that contains `package.json` |
| `npm run setup` fails with `EPERM` or `EBUSY` on Windows | Stop the app (Ctrl+C) and close other terminals in this folder, then run it again |
| "Too many new accounts" | Wait for the time in the message, or change the [limits](#limits-at-sign-up) |
| "The sample records could not be added" | Your account is complete, with an empty book. Choose **Add sample records** on the dashboard to try again |
| Lost the recovery code | Sign in and create a new one under **Settings, Login** |
| `npm run setup` fails | Check that `node -v` shows 22.14 or newer and that the internet connection works, then run it again. Use this command and not `npm install`, which can try to compile the database library |
| "Too many wrong attempts" | After five wrong passwords the login is locked for 10 minutes. The message disappears by itself. **Forgot password?** works during the lock |
| The code does not arrive | Look in the spam folder. If email is not set up, the code is in the terminal or in `docker compose logs app`. A code works for 5 minutes |
| "Starting the server" stays on screen | A free host stops the server when nobody uses it. It answers after about a minute. If it takes longer, look at the log of the host |
| "This server cannot send SMS codes yet" | `SMS_PROVIDER` is set, but a Fast2SMS key is missing. Complete the [phone codes](#phone-codes-by-sms) settings, or remove `SMS_PROVIDER` |
| "This server cannot send email yet" | Fill in the [email settings](#send-real-email) |
| "Your books are locked until …" | Unlock the month under **GST summary**, or use a later date |
| Forgotten password | Choose **Forgot password?**, then a link by email (works 15 minutes, once) or your recovery code. Then sign in as usual |
| Forgotten password, no email and no recovery code | On the computer that runs the app: `npm run reset-password -- EMAIL_OR_PHONE`, or with Docker `docker compose exec app node scripts/reset-password.js USERNAME`. It prints a temporary password |
| "Something went wrong on the server" | Find the reference from the message in the log: `docker compose logs app`, or the terminal where the app runs |
| Restored the wrong backup | The data from before each restore is in the `before-restore` folder inside `data/books/` and the number of your account. The last five copies are kept |

To check that the app is alive, open <http://localhost:3000/api/health>. More detail is under **Settings, App status**.

## Uninstall

This deletes all invoices. Download a backup first. GST law asks a business to keep its records for 72 months after the annual return is due.

To delete only one account, use **Settings, Login, Delete account**. To remove the app:

- With Docker: run `docker compose down --volumes --rmi local`, then delete the folder.
- Without Docker: stop the app and delete the folder.

## Develop

```
npm run setup
npm run dev:server     # the server, restarts on changes
npm run dev:client     # the screens on http://localhost:5173
npm test               # all tests
npm run smoke          # uses the installed app from the outside, in a temporary folder
npm run sample         # the app with the sample business
npm run release        # tests, then release/gst-invoicing-<version>.zip
```

To publish a release: raise the version in `package.json` (`npm version 1.5.1 --no-git-tag-version`) and in `compose.yaml`, describe it in `CHANGELOG.md`, commit, and run `npm run release`. It makes the ZIP from the last commit, so `.env`, `data` and other files that are not in Git can never be in it. Unzip it into a new folder, run `npm run setup` and `npm run smoke` there, and only then upload it to a GitHub release with the tag `v` and the version.

`.github/workflows/checks.yml` tells GitHub to run the tests on Linux and Windows with Node.js 22.14, 22 and 24 for every change on `main`, to install the ZIP on both, and to build and use the Docker image. Look at the result on the [Actions page](https://github.com/nikhilreddy-1011/GST-Invoicing-App/actions) before you publish.

[docs/CODE-GUIDE.md](docs/CODE-GUIDE.md) explains how the code is organised and why.

## Credits

Built with AI assistance (Claude). Typefaces: Inter by Rasmus Andersson and Mukta by Ek Type, both under the SIL Open Font License. Icons: Lucide, under the ISC License.
