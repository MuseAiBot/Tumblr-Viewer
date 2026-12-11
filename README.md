<div align="center">
<img src="https://capsule-render.vercel.app/api?type=waving&color=0:7c5cfc,100:f472b6&height=180&section=header&text=Tumblr-Viewer&fontSize=42&fontColor=ffffff&animation=fadeIn" alt="Tumblr-Viewer banner" />
# Tumblr-Viewer

![Tumblr-Viewer](assets/hero.svg)
> Fast Tumblr dashboard viewer: new posts, images and video, no Tumblr UI.
![Muse AI](https://img.shields.io/badge/Muse%20AI-7c5cfc?style=for-the-badge)
![museai](https://img.shields.io/badge/museai-7c5cfc?style=flat-square)
![FedPromptly](https://img.shields.io/badge/FedPromptly-fedpromptly.com-ff7a59?style=flat-square)
</div>

---

# Tumblr Viewer

Fast Tumblr dashboard viewer: new posts, images and video, no Tumblr UI.

A clean image grid of new posts from the blogs you follow. Newest first,
no algorithm, no Tumblr chrome. Click any image for full size. Videos play
inline. Every card has a Download button that saves the full-size file.

## How it works

One Cloudflare Worker does everything:

- On a schedule (every 30 minutes) it calls the Tumblr API
  `GET /v2/user/dashboard` with OAuth 1.0a, read-only, 5 pages of 20 posts.
- It pulls images and videos out of the NPF post content, including the
  reblog trail, where most media actually lives.
- It stores one JSON snapshot in Workers KV, capped at the newest 300 posts.
- Viewing is one static page plus one JSON load. No agent, no server, no
  tokens spent to look at it.

## Files

- `worker.mjs` — the whole viewer: dashboard fetch, snapshot cache,
  viewer page, manual refresh endpoint, download proxy.

## Setup

1. Create a Tumblr OAuth app and authorize it for read-only dashboard access.
2. Create a KV namespace and bind it as `TUMBLR_KV`.
3. Set four Worker secrets (never put them in code):
   `TUMBLR_CONSUMER_KEY`, `TUMBLR_CONSUMER_SECRET`,
   `TUMBLR_ACCESS_TOKEN`, `TUMBLR_TOKEN_SECRET`.
4. Deploy the Worker and add a cron trigger (`*/30 * * * *`).
5. Endpoints: `/` viewer page, `/snapshot.json` cached snapshot,
   `/refresh` manual refresh (once per 10 minutes), `/dl?u=<media URL>`
   download proxy (Tumblr media hosts only).

## Notes

- The Tumblr API returns 20 posts per call and allows 1,000 calls an hour,
  5,000 a day, per key. A refresh costs 5 calls.
- No feed content lives in this repo. It only holds the viewer code.
