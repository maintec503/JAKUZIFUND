# JakuziCrypto bot

A private bot for your own wallet. It watches pump.fun for brand-new coins, runs your
"legit coin" checks, buys the ones that pass, and sells each one automatically at your take-profit,
stop loss or time limit. A password-protected control panel lets you change settings, start and
stop buying, sell one coin, or hit the **kill switch** to sell everything at once.

> **Money is not guaranteed.** Most new pump.fun coins fall to zero within minutes. Many never
> reach 2x, let alone 20x. Only use money you can afford to lose completely.

## How it trades

- **New coins:** the live pump.fun launch feed from PumpPortal.
- **Buying and selling:** PumpPortal builds each trade. The bot signs it on your computer with
  your wallet key and sends it to Solana. Your key never leaves your computer. PumpPortal may
  charge a small fee per trade (see pumpportal.fun).
- **Prices:** read straight from Solana every 1.5 seconds, on the pump.fun curve and after the
  coin graduates to PumpSwap.
- **20x note:** on the pump.fun curve a coin can rise at most about 15x from launch before it
  graduates to PumpSwap. A 20x target therefore only hits on coins that graduate and keep rising.

## Setup (Windows or Mac)

1. Install **Node.js 20 or newer** from https://nodejs.org (the "LTS" button).
2. Download this repository: on GitHub press **Code → Download ZIP**, then unzip it.
3. Open a terminal in the `bot` folder:
   - **Windows:** open the `bot` folder, click the address bar, type `cmd`, press Enter.
   - **Mac:** right-click the `bot` folder → **New Terminal at Folder**.
4. Install the bot's parts:
   ```
   npm install
   ```
5. Make your settings file: copy `.env.example` to a new file named `.env` in the same folder
   and fill it in:
   - `DASHBOARD_PASSWORD`: a password for the control panel (at least 10 characters).
   - `WALLET_PRIVATE_KEY`: the private key of the wallet to trade with. In Phantom: Settings →
     Manage Accounts → your account → Show Private Key. **Make a new wallet just for the bot**
     and put in only what you are willing to lose. Leave it empty to try test mode first.
   - `SOLANA_RPC_URL`: the free public one works but is slow. A free private one from Helius or
     QuickNode makes buys noticeably faster.
6. Start it:
   ```
   npm start
   ```
7. Open **http://localhost:3000** in your browser and sign in with your password.

The bot runs only while that terminal window stays open and the computer is awake. To run it
around the clock, put it on a small always-on server (a VPS) and open the panel through an SSH
tunnel. Don't expose the panel directly to the internet.

## Home page: two sides

After you sign in, the home page has two sections:

- **pump.fun**: the bot's control panel (also at http://localhost:3000/pump).
- **MT5**: type your MT5 login number and your broker's server name, press **Open MT5**, then
  enter your password inside the MetaTrader window. That window is MetaQuotes' official web
  terminal, so JakuziCrypto never sees your password. Open the **Trade** tab at the bottom for
  your running trades. It works only if your broker allows MetaQuotes' web terminal; if your
  server isn't found, use your broker's own web terminal.

The locked online page (`index.html`, opened with your page password) has the same home page.
Its MT5 side works from anywhere; its pump.fun button opens the bot on the computer running it.

## Using it

1. Start in **Test mode** (on by default). It uses real launches and real prices, but buys and
   sells are only recorded, not sent. Watch it for a while and see how your settings would have done.
2. Set **Risk per coin**, **Take profit**, **Stop loss**, **Close after** and **Max coins at once**,
   then press **Save settings**.
3. Untick Test mode and save to trade for real, then press **Start buying**.
4. **Stop buying** stops new buys. Coins you already hold still sell at your targets.
5. **KILL SWITCH** stops buying and sells every open coin right now at its current price, which can
   be a loss.

## Safety

- `.env` holds your wallet key and password. Never share it, never upload it. It is already
  excluded from git.
- Anyone with your wallet key can empty that wallet.
- The panel only listens on your own computer (`HOST=127.0.0.1`).
- Trades and settings are saved in `bot/data/state.json`, so a restart keeps tracking your coins.
