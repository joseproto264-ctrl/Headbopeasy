# Headbop Studio

Make any photo headbop, save it as a video, tip, and get on the leaderboard.

## Deploy on Vercel
1. Import this repository in Vercel and press Deploy (no build settings needed).
2. Storage → add a Redis database (Redis or Upstash) and connect it to the project.
3. Settings → Environment Variables → add `ADMIN_KEY` (a secret of 12+ characters). Never commit it here.
4. Redeploy.

Confirm tips at `/owner.html` after checking they arrived in your wallet.
