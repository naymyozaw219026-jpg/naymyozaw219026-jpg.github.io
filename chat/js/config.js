// =====================================================================
// App settings. Fill in SUPABASE_URL and SUPABASE_KEY (README.md, step 4).
// The publishable (anon) key is meant to be public: it is safe in this file.
// NEVER put the "secret" or "service_role" key here.
// =====================================================================
export const CONFIG = {
  SUPABASE_URL: "https://atpdxvbczshhbmhhvenh.supabase.co",   // the Supabase project (created as "Fita chat")
  SUPABASE_KEY: "sb_publishable_iRxBm3q5ffF3BfMgQyRQcA_-6LjaoRr",   // publishable key (public by design)

  // Show "Continue with Google" — switch on only after README step 6 (Google setup).
  GOOGLE_LOGIN: true,   // web 1.9.3: offered once Supabase has Google switched on
  // The Google Cloud "Web client" ID (public, not a secret — the secret stays in Supabase only).
  // Phones on the Myanmar bridge need it: Google answers the app itself there (GOOGLE-LOGIN-PLAN.md §5).
  // Empty: no Google login on the bridge (everywhere else it works without it).
  GOOGLE_CLIENT_ID: "147238931812-ngt52e1gp3j2tq9djgvvgmrur9509ovv.apps.googleusercontent.com",

  // For notifications: the public half of the key pair in supabase/secrets.env (README step 8).
  VAPID_PUBLIC_KEY: "BML2b0DIo2yxGZxTGigz7Bf732Uhfdh0Z6ixOo2GJOV9-cdPXmcJawnkgymtCMhsf8I0PUhflZahzDOrpdsrpGQ",

  // People log in with a username; Supabase needs an e-mail, so the app turns
  // "maung" into "maung@<this domain>" behind the scenes. No e-mail is ever sent.
  // The domain must exist in DNS (Supabase may check that); this one is your own GitHub Pages
  // address, which accepts no mail, so these addresses can never reach anyone.
  // Do not change this after people have signed up, or they can no longer log in.
  USERNAME_EMAIL_DOMAIN: "naymyozaw219026-jpg.github.io",

  APP_NAME: "Fita chat",
  APP_VERSION: "1.10.17",
  // The download page (APK + install steps), linked from the login screen.
  DOWNLOAD_URL: "https://naymyozaw219026-jpg.github.io/fita/",
  // Full privacy policy (also given to Google Play), linked from the in-app privacy text.
  PRIVACY_URL: "https://naymyozaw219026-jpg.github.io/fita/privacy/",
  // Terms of use (web 1.6.3): what is not allowed, reports, blocking — linked at sign-up and in About.
  TERMS_URL: "https://naymyozaw219026-jpg.github.io/fita/terms/",
  // About › "Share the app link" sends the Google Play page (web 1.10.16), not the site address.
  PLAY_URL: "https://play.google.com/store/apps/details?id=com.zaw.fitasocial",
  // Me › Help & feedback › "Write to the Fita team" opens the chat with this account (the app owner's
  // account id, web 1.8.0; empty: the row is not shown)
  SUPPORT_ID: "7a611175-d585-4967-a8b0-dc1b128b6a22",
  PAGE_SIZE: 50,            // messages loaded at a time
  MEDIA_KEEP_DAYS: 30,      // photos/videos are removed after this many days (free storage is 1 GB)
  MAX_VIDEO_MB: 50,         // Supabase free plan: 50 MB per file
  // Videos are made smaller on the phone before sending (js/video.js, web 1.6.0):
  VIDEO_SHORT_SIDE: 720,          // 720p
  VIDEO_BITRATE: 1000000,         // 1 Mbit/s picture (+ 96 kbit/s sound) = about 8 MB a minute
  VIDEO_COMPRESS_OVER_MB: 20,     // bigger than this (or sharper than 720p) -> compress
  VIDEO_MAX_MINUTES: 6,           // longer videos would still be over 50 MB
  IMAGE_MAX_SIDE: 1600,     // photos are resized to at most this many pixels before sending
  RING_SECONDS: 45,         // how long a call rings before it counts as missed
  CONNECT_SECONDS: 45,      // answered but the phones can't reach each other: give up and say why
  // The bridge (Cloudflare Worker, proxy/worker.js) for phones that can't reach supabase.co
  // (blocked by some Myanmar internet providers). Empty = no bridge.
  BRIDGE_URL: "https://fita-api.naymyozaw219026.workers.dev",
};
