# JakuziCrypto bot

A private robot for your own wallet that trades only on pump.fun. It buys every brand-new coin
the moment it launches (or, if you switch checks on, only coins that pass them), and sells each one
automatically at your take-profit, stop loss or time limit. A password-protected panel lets you set
how much to risk per coin and when to close, see every coin it bought, sell one coin, or hit the
**kill switch** to sell everything at once.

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

## Run it on a Vultr server (works from your phone)

You need a Vultr server running **Ubuntu** (22.04 or 24.04). The smallest plan is enough.

1. In the Vultr dashboard open your server and press **View Console** (or connect with an SSH app
   such as Termius on your phone, using the root password shown in Vultr).
2. Log in as `root`, then paste this one line and press Enter:
   ```
   curl -fsSL https://raw.githubusercontent.com/maintec503/JAKUZIFUND/main/bot/install.sh | bash
   ```
3. It asks for a **panel password** (12+ characters; press Enter to have one made for you) and
   optionally your own domain name (press Enter to use a free address).
4. At the end it prints your robot's address, like `https://203-0-113-5.sslip.io`. Open it on your
   iPhone, sign in, and use the **Wallet** box to paste your wallet's private key.

The robot runs 24/7 and restarts by itself. Run the same line again any time to update it; your
settings, trades and wallet are kept. If the address doesn't open, make sure the server's Vultr
firewall allows ports 80 and 443.

The installer normally uses Caddy for the secure address. If your server already runs **nginx**
on ports 80/443 (for example for another website), it leaves nginx in charge instead: it adds a
separate nginx site only for the robot's address and gets a free HTTPS certificate for it with
Let's Encrypt (certbot), so your other nginx websites keep working.

## Setup on your own computer (Windows or Mac)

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

## Using it

1. Start in **Test mode** (on by default). It uses real launches and real prices, but buys and
   sells are only recorded, not sent. Watch it for a while and see how your settings would have done.
2. Set **Risk per coin**, **Take profit**, **Stop loss**, **Close after**, **Max coins at once**
   and **Max buys per hour**, then press **Save settings**. The last two are your brakes: with
   checks off the robot tries to buy every new coin, and pump.fun can launch many a minute.
   Each coin also costs a little SOL in fees and a token account deposit (about 0.002 SOL). The
   robot closes the empty token account after each sale, so that deposit comes back.
   **Take profit** and **Stop loss** look at what selling would really bring back after all fees,
   so "take profit at 2x" means $1 really comes back as about $2. The **Quick small profits**
   button fills in $1 per coin, sell at 2x, stop loss 40% and close after 15 minutes.
   Optionally switch on **Only buy coins that pass these checks**.
   The robot always skips coins that are not priced in SOL the normal way (their price curve on
   Solana holds no real SOL). It cannot value those, so it could not set take profit or stop loss.
   It reads every coin's price from Solana itself, not from the launch feed, which can be wrong.
3. Untick Test mode and save to trade for real, then press **Start hunting**.
4. **Stop buying** stops new buys. Coins you already hold still sell at your targets.
5. **KILL SWITCH** stops buying and sells every open coin right now at its current price, which can
   be a loss.

## Buy trending coins

Press **Buy trending coins** (under the robot) and the robot researches the pump.fun coins that
are trending right now, then buys up to **Coins to buy per press** (default 3) that pass every
check, with your risk per coin. They show a TRENDING tag and sell by your take profit, stop loss
and close-after rules, like every other coin. It works in test mode too.

Where the data comes from: GeckoTerminal's trending lists for the last hour and last 5 minutes
(only pump.fun coins priced in SOL), Solana itself, DexScreener and RugCheck. The checks, cheapest
first (a coin is skipped at its first failed check; tap it in the panel to see why):

| Check | Passes when |
| --- | --- |
| Real pump.fun coin | the trending pool is pump.fun's own (its bonding curve, or the PumpSwap pool pump.fun makes when a coin graduates), worked out from the coin's address. Coins made elsewhere and put on PumpSwap fail. |
| Priced in SOL | its pool on Solana can be read and holds SOL |
| Enough money in the pool | SOL in the pool, both sides, is at least **Min money in the pool** (default $20,000) |
| Not brand new | on its current pool for at least **Min age** (default 30 minutes) |
| Many traders | at least **Min traders in the last hour** (default 150) |
| Healthy buying | buyers are at least 90% of sellers, and not over 8 times sellers (one-sided buying is often bots pumping a coin) |
| Not pumped or crashing | up no more than **Skip if up more than** (default 300%) and down no more than 30% in the last hour |
| Not a copycat | no bigger trending coin has the same name |
| Has website / X / Telegram | DexScreener lists at least one (can be switched off) |
| Holders spread out | top 10 wallets hold at most **Max % held by top 10 wallets** (default 30%), pools and lockers not counted (RugCheck) |
| Insiders hold little | wallet groups RugCheck links together hold at most **Max % held by insiders** (default 20%) |
| Not flagged by RugCheck | not marked rugged, no "danger" risks, mint and freeze authority off |

It also respects **Max coins at once** and the daily loss limit, and never buys a coin it already
holds. It trades only on pump.fun: on the curve, or on PumpSwap for graduated coins. The free
GeckoTerminal plan allows a limited number of requests per minute, so if you press the button
many times in a row it can say it is busy: wait a minute and press again.

**Passing every check does not make a coin safe.** Trending coins are often already up a lot,
and they can fall fast.

## Safety

- `.env` holds your wallet key and password. Never share it, never upload it. It is already
  excluded from git.
- Anyone with your wallet key can empty that wallet.
- The panel only listens on your own computer (`HOST=127.0.0.1`).
- Trades and settings are saved in `bot/data/state.json`, so a restart keeps tracking your coins.
