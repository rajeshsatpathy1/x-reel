# How it works

```mermaid
flowchart TD
    A["You press Alt+V, click Open video feed,<br>or click a video's ⛶ button"] --> B["feed.js (runs inside X's page)"]
    B --> C["Turn on X's hidden immersive-viewer switches<br>(X's own feature-switch override)"]
    C --> D["Report a narrow screen for a moment<br>(the viewer only opens below 800px)"]
    D --> E["Open /user/status/id/mediaviewer<br>for the chosen video"]
    E --> F{"Viewer opened?"}
    F -- Yes --> G["Ask the viewer to load<br>X's recommended videos"]
    G --> H["Add desktop controls: wheel and keys,<br>settings menu, auto-next, full screen"]
    F -- No --> I["content.js fallback reel:<br>videos from the current page, one at a time"]
    H --> J["Esc closes the feed and returns to the timeline<br>(opened from ⛶: leaving full screen does too)"]
```

## Files

| File | Role |
|---|---|
| `feed.js` | Runs in X's page context. Opens and drives X's immersive video viewer. |
| `content.js` | Auto scroll, the fallback reel, and the bridge to the popup. |
| `popup.html` / `popup.js` | Extension popup: open the feed, auto scroll, settings. |
| `manifest.json` | Extension setup (Manifest V3). |

`content.js` and `feed.js` talk through `xas:feed` / `xas:feed-state` DOM events, since they run in separate JavaScript worlds.

[← Back to README](../README.md)
