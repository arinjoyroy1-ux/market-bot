# Market bot

NIFTY 50 and SENSEX option snapshots from INDmoney and Zerodha, with login reminders. It runs free on GitHub, even when your phone is off. You use it as an app on iPhone or Android: nothing to install, and no Python on your phone.

- **Snapshots:** at :20 and :50 from 09:20 to 15:50 IST, Monday–Friday. Each is emailed to you, saved as a CSV, and shown in the app with charts.
- **INDmoney:** logs in by itself every morning.
- **Zerodha:** you tap **Log in to Kite** in the app once each morning. You get a phone notification if you forget.
- **Holidays:** skipped automatically.

GitHub can start scheduled runs a few minutes late when it is busy.

## One-time setup (about 15 minutes, on a computer or phone browser)

### 1. Turn on the app page
On GitHub, open the repository → **Settings → Pages** → Source: **Deploy from a branch**, Branch: `main`, folder `/docs` → **Save**.
Your app link is `https://<your-github-name>.github.io/market-bot/`.

### 2. Add your settings
Go to **Settings → Secrets and variables → Actions**.

**Secrets** (New repository secret):

| Name | What to put |
|---|---|
| `IND_CLIENT_ID` | Client ID from https://indstocks.com/app/api-trading/access-tokens |
| `IND_MPIN` | Your INDmoney MPIN |
| `IND_TOTP_SECRET` | The authenticator **key** (letters and numbers). You get it when you set up TOTP on that page. Tap "can't scan?" or "enter key manually" to see it. If you already set up TOTP and didn't keep the key, reset TOTP there to get a new one. Add the key to your authenticator app too. |
| `KITE_API_SECRET` | API secret of your Kite Connect app (developers.kite.trade) |
| `GMAIL_USER` | Your Gmail address |
| `GMAIL_APP_PASSWORD` | A Gmail App Password (Google Account → Security → 2-Step Verification → App passwords) |
| `EMAIL_TO` | Where snapshots go (can be the same Gmail) |
| `NTFY_TOPIC` | A long, random name, e.g. `market-bot-x7k2p9q4`. Install the **ntfy** app and subscribe to it. |

**Variables** tab (New repository variable):

| Name | What to put |
|---|---|
| `KITE_API_KEY` | API key of your Kite Connect app |

In your Kite Connect app on developers.kite.trade, set **Redirect URL** to `https://<your-github-name>.github.io/market-bot/callback.html`.

### 3. Make a token for the app's buttons
Go to GitHub → your photo → **Settings → Developer settings → Fine-grained tokens → Generate new token**.
- **Repository access:** only `market-bot`
- **Permissions:** Actions → **Read and write**
- **Expiration:** up to 1 year

Copy the token. The first time you tap a button in the app, it asks for the token and remembers it on that phone. This token can only start this bot. It cannot read your secrets.

### 4. Put it on your phone
- **iPhone:** open your app link in **Safari** → **Share** → **Add to Home Screen**.
- **Android:** open it in **Chrome** → **⋮** → **Add to Home screen** (or **Install app**).

### 5. Check it
In the app, tap **Test email** and **Test notification**. Then go to **Actions** on GitHub, open **Market bot**, choose **Run workflow** → `snapshot`. New readings appear in the app within about 2 minutes.

## Every morning
INDmoney logs in by itself. Open the app and tap **Log in to Kite**, then sign in with your Zerodha ID, password and code. That's it.

## Good to know
- The app page is public (that is how free GitHub Pages works). It shows only market readings, login status and run times. Your passwords, MPIN and keys stay in GitHub Secrets. The day's login tokens are kept encrypted.
- Storing your MPIN and authenticator key lets the bot log in to INDmoney for you. Anyone who can change your GitHub account's secrets could use them, so keep 2-step verification on for GitHub.
- Free on public repositories; GitHub Actions minutes are unlimited for them.
- The VWAP view describes where prices stand against VWAP. It is not a prediction or trade advice.
