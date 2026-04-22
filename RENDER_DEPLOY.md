# Deploy Profit Snipe to Render — Step by Step

## Auto-deploy (push → live site)

For every `git push` to `main` to **start a deploy on its own** (no manual “Deploy” in the dashboard each time):

1. Open [Render Dashboard](https://dashboard.render.com) → your **Web Service** (not the database).
2. **Settings** → **Build & Deploy**.
3. **Branch:** `main` (or whichever branch you use).
4. **Auto-Deploy:** **Yes** (On commit).

After that, pushing to that branch is enough; Render clones the repo, runs `npm install && npm run build`, and runs `npm start`. If Auto-Deploy is Off, new commits stay on GitHub until you click **Manual Deploy**.

---

## 1. Push your code to GitHub

```bash
git add .
git commit -m "Ready for deploy"
git push origin main
```

(Use your actual branch name if not `main`.)

---

## 2. Create a PostgreSQL database on Render

1. Log in to [render.com](https://render.com)
2. **New** → **PostgreSQL**
3. Name it (e.g. `profit-snipe-db`)
4. Choose a region close to your users
5. **Create Database**
6. Open the database and copy the **Internal Database URL** (you’ll need it later)

---

## 3. Create a Web Service

1. **New** → **Web Service**
2. Connect your GitHub repo (e.g. `Profit-Snipe-1`)
3. Configure:
   - **Name:** `profit-snipe` (or similar)
   - **Region:** same as the database
   - **Branch:** `main` (or your deploy branch)
   - **Root Directory:** leave blank
   - **Runtime:** `Node`
   - **Build Command:** `npm install && npm run build`
   - **Start Command:** `npm start`

---

## 4. Add environment variables

In the Web Service → **Environment** tab, add:

| Key | Value | Required |
|-----|-------|----------|
| `NODE_ENV` | `production` | Yes |
| `DATABASE_URL` | *(from PostgreSQL step)* | Yes |
| `SESSION_SECRET` | 32+ random chars (e.g. `openssl rand -hex 32`) | Yes |
| `POLYGON_API_KEY` | Your Polygon.io API key | Yes |
| `APP_URL` | `https://your-app-name.onrender.com` | Yes |
| `STRIPE_SECRET_KEY` | From Stripe Dashboard | Yes |
| `STRIPE_PUBLISHABLE_KEY` | From Stripe Dashboard | Yes |
| `STRIPE_WEBHOOK_SECRET` | From Stripe (after adding webhook) | Yes |
| `STRIPE_PRODUCT_STARTER` | Stripe product ID | Yes |
| `STRIPE_PRODUCT_PRO` | Stripe product ID | Yes |
| `STRIPE_PRODUCT_PREMIUM` | Stripe product ID | Yes |
| `CORS_ORIGINS` | `https://your-app-name.onrender.com` | Yes |
| `DISABLE_TEST_USER` | `true` | Recommended for prod |
| `ADMIN_EMAIL` | Your admin email | Optional (override default) |
| `ADMIN_PASSWORD` | Your admin password | Optional (override default) |
| `ALLOW_DESTRUCTIVE_CLEAR` | `true` | Only if you want admin clear |
| `GOOGLE_SHEETS_*` | If using Sheets logging | Optional |

---

## 5. Push the database schema

Before the first deploy (or right after):

1. **Option A — From your machine:**  
   Set `DATABASE_URL` to the Render DB URL and run:
   ```bash
   npm run db:push
   ```

2. **Option B — Add to build:**  
   Change the build command to:
   ```
   npm install && npm run build && npm run db:push
   ```

---

## 6. Configure Stripe for production

1. In **Stripe Dashboard** → **Developers** → **Webhooks**, add an endpoint:
   - **URL:** `https://your-app-name.onrender.com/api/stripe/webhook`
   - **Events:** `checkout.session.completed` (and any others you use)

2. Copy the **Signing secret** and set it as `STRIPE_WEBHOOK_SECRET` in Render.

3. Update **Checkout settings** (if needed) to use your Render app URL.

---

## 7. Deploy

1. Click **Create Web Service** (or **Manual Deploy** if it already exists).
2. Wait for the build and deploy to finish.
3. Open `https://your-app-name.onrender.com` and test.

---

## 8. Notes

- **Cold starts:** Free tier sleeps after ~15 minutes. First request can take 30–60 seconds.
- **Custom domain:** In the Web Service → **Settings** → **Custom Domain**, add your domain.
- **`APP_URL`:** After adding a custom domain, set `APP_URL` to `https://yourdomain.com`.
- **Logs:** Use **Logs** in the Render dashboard to debug startup or runtime errors.

Deploy trigger marker: 2026-04-22T13:45Z
