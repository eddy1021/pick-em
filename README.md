# Pick’Em

A zero-backend online party game for secretly predicting multi-sport game outcomes (winner + whole-number margin) and sharing ranked standings photos.

## How It Works

1. **Set up the slate (Host):** Add any number of matchups with 3 fields per row — a short tag (e.g. `NBA`, `MLB`, `NFL`) plus Opponent 1 (`SAS`) and Opponent 2 (`OKC`). Choose whether everyone’s picks will be shown on results (e.g. `SAS(2), NYK(7)`) or kept hidden, and open predictions immediately — no need to wait for players to join first.
2. **Join anytime & submit secret picks:** Share the invite link so friends can join whenever they’re free, see the picks-visibility rule clearly, submit winner + whole-number margin (`>= 1`), and edit their picks anytime before lock. **Nobody** — including the host — can see others’ predictions while voting or while entering final scores.
3. **Close joins / lock & enter real results (Host):** Optionally close the room to new players at any time, then lock predictions to freeze edits and block new joiners while waiting for games to finish — and unlock back to predicting anytime before results are published if someone still needs to join or edit. Enter actual winners and margins (or **Draw** / **Skip / Postponed**) once games end, and edit final scores afterward if you spot a typo.
4. **Standings & Save Image:** Ranks everyone by:
   - **Primary:** Most correct winners.
   - **Tie-breaker:** Lowest sum of **signed margin distance** across all scored games (`|predictedSigned - actualSigned|`, where Team A winning by `M` is `+M` and Team B winning by `M` is `-M`).
   - Tap **Save image** to download or share a `1080px` portrait PNG card straight to WhatsApp, LINE, iMessage, or Discord.

---

## Try Locally Right Now

```bash
cd /usr/local/google/home/eddyhsu/pick-em
python3 -m http.server 8081
```

Open `http://localhost:8081`, create a room, click **Load sample**, and use **Add Demo Friend** or **Open Friend Tab ↗** to test the whole flow immediately.

---

## Go Online With GitHub Pages + Firebase

You can **reuse an existing Firebase project** (for example, alongside Out of Ten) — Pick’Em stores all rooms under `/pickemRooms`, so it never collides with `/rooms`.

1. **Add Pick’Em rules to Firebase Realtime Database:**
   - Open **Firebase Console → Realtime Database → Rules**.
   - If using a **new** Firebase project: paste [`database.rules.json`](./database.rules.json) and click **Publish**.
   - If **reusing an existing project** alongside Out of Ten: add the `"pickemRooms": { ... }` block from [`database.rules.json`](./database.rules.json) right beside `"rooms": { ... }` inside `"rules"` and click **Publish**.
2. **Deploy via GitHub Pages:**
   - Create a public repo (e.g. `pick-em`) on GitHub.
   - Add repository secret **`FIREBASE_CONFIG_JSON`** under **Settings → Secrets and variables → Actions** with your Firebase web config JSON.
   - Under **Settings → Pages → Source**, choose **GitHub Actions**.
   - Push this folder to `main` — [`.github/workflows/deploy.yml`](./.github/workflows/deploy.yml) generates `config.js` from the secret and stamps every asset with `?v=<sha>` for instant mobile cache-busting.
   - Make sure `<your-username>.github.io` is listed under **Firebase Console → Authentication → Settings → Authorized domains** (already configured if you deployed Out of Ten on the same GitHub account & Firebase project).
