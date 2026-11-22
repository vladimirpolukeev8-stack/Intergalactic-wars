# Background music assets

Upload the two authorized MP3 tracks into this directory with these exact filenames:

- `SpaceX - Sadness-1.mp3` — lobby background music
- `Cursed Void, bs1de music - Ascent.mp3` — battle background music

The game loads the tracks from same-origin `/music/` URLs. Both tracks loop. Switching between lobby and battle uses a short crossfade. Existing music volume and mute controls apply to the MP3 tracks. If a file is missing, blocked, or fails to load, the existing procedural soundtrack is used as a fallback.

Only publish these tracks if you have permission to distribute them in the game.
