# Market bot

NIFTY 50 and SENSEX option snapshots from INDmoney and Zerodha, as an app on your iPhone or Android phone. It runs on Netlify's free plan. Claude isn't needed, and nothing is installed on your phone.

- A **login page** with your own password, then log in to INDmoney (MPIN + 6-digit code) and Zerodha (Log in to Kite) inside the app.
- **Snapshots** at :20 and :50 from 09:20 to 15:50 IST, Monday–Friday, emailed to you with the day's tables and a CSV file, and shown in the app with charts.
- **Login reminders** as phone notifications from 07:00 until you're logged in.
- Holidays are skipped automatically.

## Setup (about 15 minutes)

### 1. Put the app on Netlify
1. Open https://app.netlify.com and sign up with **GitHub**.
2. **Add new project → Import an existing project → GitHub**. Allow Netlify to see the `market-bot` repository, then pick it.
3. Leave every setting as it is and press **Deploy**.
4. Optional: **Project configuration → Change project name**, e.g. `arinjoy-market-bot`. Your app is then at `https://arinjoy-market-bot.netlify.app`.

### 2. Add your settings
**Project configuration → Environment variables → Add a variable**, one for each:

| Name | What to put |
|---|---|
| `APP_PASSWORD` | Any password you choose; it opens the app |
| `KITE_API_KEY` | API key of your Kite Connect app (developers.kite.trade) |
| `KITE_API_SECRET` | API secret of that app |
| `IND_CLIENT_ID` | Client ID from https://indstocks.com/app/api-trading/access-tokens (or type it in the app once) |
| `RESEND_API_KEY` | Sign up free at https://resend.com, then **API Keys → Create API key** |
| `EMAIL_TO` | The email you signed up to Resend with |
| `NTFY_TOPIC` | A long random name, e.g. `market-bot-x7k2p9q4`. Subscribe to it in the free **ntfy** app. |
| `IND_MPIN`, `IND_TOTP_SECRET` | *Optional.* Lets INDmoney log in by itself every morning. The TOTP secret is the authenticator key shown when you set up TOTP on indstocks.com. |

Then go to **Deploys → Trigger deploy → Deploy project** so the app picks up the settings.

### 3. Connect Kite
In your app on https://developers.kite.trade, set **Redirect URL** to `https://<your-app>.netlify.app/callback`.

### 4. Put it on your phone
- **iPhone:** open your app link in **Safari**, enter your password, then **Share → Add to Home Screen**.
- **Android:** open it in **Chrome** → **⋮ → Add to Home screen**.

In the app, tap **Test email** and **Test notification** to check both work.

## Every morning
Open the app and log in to INDmoney (MPIN + code) and Zerodha (**Log in to Kite**). If you added `IND_MPIN` and `IND_TOTP_SECRET`, INDmoney logs in by itself. Once you're logged in, the bot prepares the day's option list and runs the snapshots by itself.

## How it works
- `netlify/functions/app.mjs`: the website (login page, dashboard, buttons)
- `netlify/functions/tick.mjs`: runs every 10 minutes on weekdays and decides whether a snapshot or a login reminder is due
- `netlify/functions/lib/core.mjs`: broker logins, calculations, emails and notifications
- Readings and logins are kept in Netlify Blobs (built in, nothing to set up).

The VWAP view describes where prices stand against VWAP. It is not a prediction or trade advice.
