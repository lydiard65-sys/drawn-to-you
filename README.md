# Drawn to You

A private board for two people: twelve shared tiles (typed notes or handwriting with replay), one chat thread, and Ncall voice or video.

It's hosted as static files on GitHub Pages. There's no server and no account.

- **Sync and call signalling** go through [ntfy.sh](https://ntfy.sh) public topics. The app reads them over Server-Sent Events.
- **Topic names** are derived from a private pair code (SHA-256). Tile drawings, call offers, answers and ICE candidates are encrypted with AES-GCM, using a key derived from the same code.
- **Lock-screen alerts** come through the free ntfy app. Each person subscribes to their own alert topic, which the app shows under **Lock-screen alerts**. The alert text holds the chat or note text.
- **The board** lives in each phone's localStorage. ntfy keeps messages for about 12 hours. If one phone has been away longer than that, it catches up from the other phone the next time both are open.
- **Calls** use WebRTC with Google's public STUN only. There's no TURN relay.

The pair code isn't stored in this repository. Each person opens a private link:

```text
https://lydiard65-sys.github.io/drawn-to-you/?k=<PAIR_CODE>&me=jacob
https://lydiard65-sys.github.io/drawn-to-you/?k=<PAIR_CODE>&me=pammy
```
