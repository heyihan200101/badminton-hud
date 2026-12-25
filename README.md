# Badminton HUD Editor

Browser-only (Vite + React + TypeScript) editor that overlays a game-style HUD on badminton footage and exports it as MP4 or WebM.

```bash
npm install
npm run dev        # http://localhost:5173
npm run build      # static site in dist/
```

The person-detector models live in `public/models/` (EfficientDet Lite0/Lite2 from MediaPipe). MediaPipe's WASM runtime is copied from
`node_modules` into `public/mediapipe-wasm/` by a small Vite plugin, so nothing is loaded from a CDN. The page may only talk to its own server (`connect-src` in `index.html`), which also stops the usage statistics that MediaPipe would send to Google.

## Workflow

The interface is available in Chinese, Korean and English (buttons in the top bar; the choice is remembered). The names below are the English ones. The HUD on the video, also in the exported file, uses the same language.

**Zoom** (all steps): mouse wheel over the video, trackpad pinch, `+`/`-` or the buttons below the video, up to 12×. Drag to move the zoomed picture, `0` shows all of it. Markers keep their size on screen. Zoom only affects the editor, never the export.

1. **Open video**: fps is estimated automatically (editable in the top bar). Space = play/pause, ←/→ = frame step (Shift = ×10), drag the timeline to scrub.
2. **Court**: pause, pick a reference set (full court corners, or a half court / service-line box when part of the court is off-screen) and click the 4 points. Zoom in on each corner to place it exactly; the HUD is hidden meanwhile. Points can be dragged. The projected court lines show whether it fits. Hovering shows court coordinates in metres.
   - **Camera moves** (somebody knocks it, the stand gives way) are found and corrected by themselves: 1.5 s after the 4 points are set, or when an older project is opened, the program looks through the whole video in the background (about 25-40 s for 7 minutes) and lets the court follow. Moves you should know about get a button that jumps there and an amber mark on the timeline; shifts of a few px are corrected without a word. If the lines are off after a move, drag the points there: that corrects only the part up to the next move. If the picture changes too much to be matched, the panel asks you to set the points there by hand.
   - Checked on one video whose camera slid by about 80 px within a few seconds, against positions measured independently on the painted lines: median error 0.3 px, no frame above 2 px. A still camera is reported as still. Not followed: shifts below about 1.5 px, and a shake that is over within 2 s. Not tried: hand-held videos.
3. **Players**: *Find the players* needs no clicks first: it watches for up to a second, takes two people on each side of the net (one in singles) and numbers them from the far side, left to right. Players already marked in the video keep their numbers. If a number is wrong, select the player and press *⇄* next to the other one, from this frame on or for the whole video; shots and lost points go along. *Place* sets a keyframe for the selected player by hand (positions are interpolated). Finding detects people on every Nth frame, keeps only those standing on/near the calibrated court, and assigns P1–P4 with a court-space tracker that also compares clothing colours (shirt and shorts). Everybody else in the picture is followed too, so a ring does not jump over to somebody walking past the camera; labels that got exchanged anyway are noticed by the clothes and put right from the frame where it happened. Partners in exactly the same outfit can still be mixed up when they cross. When the detector loses a player, the ring turns dashed: it glides on momentum for up to 0.5 s, or, if the player is found again within 2 s, follows a smooth curve across the gap. A lost player is only picked up again on the same side of the net and within running distance (after 5 s the other side is allowed as a fallback). If the video can't be read any further, tracking retries, and otherwise stops with a message, keeping what was tracked; *Stop* works at any time. *Fix ID*: select the right label, click the wrong ring, and the two IDs swap from that frame on.
   - **Quality**: *Fast* = MediaPipe Lite0 (built in). *Accurate* = YOLOX-m. *Extreme* = YOLOX-x, every frame, several passes (whole court + columns + small tiles). The YOLOX models are not in the zip: double-click `download-models.bat` (or `npm run models`) once.
   - *Compute*: GPU = WebGPU for YOLOX / WebGL for MediaPipe, with automatic fallback to multi-threaded CPU (WASM).
4. **Shuttle**: set In / Out around one rally and press *Find the shuttle*: TrackNetV3 (WebGPU, else CPU) places a key on every frame where it sees the shuttle, while you keep editing. Then correct wrong spots by hand. Your own keys are never changed by finding again; a click also removes the automatic keys closer than the click step, X the automatic keys that follow. Automatic keys are paler on the timeline.
   - Needs a camera that stands still during the rally and `public/models/tracknet.onnx` (23 MB, not part of `download-models.bat`: copy it along). Between rallies it follows hands, legs or shuttles on the floor.
   - Shuttles of other courts are left out if the court is calibrated: those whose line of sight never crosses our court at once, and those that fly behind it by their flight in space (what is further away falls more slowly in the picture). Close to a shared border the flights of the same shuttle before and after decide.
   - Checked on one rally with 99 hand-placed keys: 95 within 15 px (1080p), median 3.4 px; the misses are blurred frames around hits. RTX 3060 Laptop: 24 s for 17 s of video.

   **Shots and rally ends** are recognised from the path right after finding it; after correcting the path press *Recognise shots and rally ends* again. A losing side is only filled in when the landing spot and the last hitter agree, everything else shows “? – choose” in the HUD tab (yellow on the timeline). Your own marks (H, X, chosen losers) always win, a shot you unmark stays away, and rallies with fewer than 3 shots are skipped because they look like the shuttle being passed back. With tracked players, longer passing between rallies is skipped too: nobody stands still for a serve and there is at most one quick shot.

   **Kind and speed of every shot** appear above the hitter's head for 1.5 s: serve, clear, smash, drop, net shot (hairpin), lift, drive. They need the court calibration, tracked players and marked shots. A wrong kind or hitter can be corrected under *Kind of shot* in the Shuttle tab; the HUD tab has a switch for the tags. The names follow the language of the editor, also in the exported video.
   - Checked on 16 rallies (95 shots) of one video: 84 shots right, usually within 1 frame, 1 wrong; 3 of the 16 rallies were too short. Of the 13 others the loser was filled in for 6, all right, and left open for 7. The rules were tuned on these rallies; two more, looked at only afterwards, were right as well.

   **By hand**: click the shuttle, and the video jumps N frames ahead (auto-advance). The path between clicks is a cubic spline plus optional smoothing. Shift+click / H marks a hit, X marks “not visible” (ends the path), Del deletes a key.
   - **High shots / out of frame**: in Shuttle mode the editor shows a dark click area around the video (mostly above it; never exported), so you can click roughly where the shuttle is. Or skip the unseen frames and click again when it comes back: gaps much longer than the click step are filled with a parabola fitted to the visible flight on both sides (dashed ring = predicted). In the HUD an edge arrow points to an off-screen shuttle, the speed holds its last reading, and the auto shot counter treats the unseen stretch as one flight.
5. **HUD**: toggle elements, scale, mini-map corner, health bars. HP drops a little with every metre run and by a chunk for each lost point. A rally ends where it was recognised, or where the shuttle path was ended with X; the side it landed on loses. Change the loser (e.g. shuttle out) or add points in the panel.
6. **Export**: writes the range as `.mp4` (H.264/AAC) one picture after the other, without playing it: about 8 times faster than real time for a 7 minute 1080p video on an RTX 3060 laptop. The window may be hidden meanwhile, and *Stop* keeps what is done. `.webm` is still recorded in real time.

Projects autosave to localStorage per video file. *Save project* / *Load project* use JSON.

## Program for Windows (ARM64 with NPU, x64)

Unzip it and start *Badminton HUD.exe*. It needs no Node.js and no internet. The finished packages are on the Releases page; to build them:

| for | command | result in `desktop\out` | runs the models on |
|---|---|---|---|
| Windows on ARM, Snapdragon X | `powershell -ExecutionPolicy Bypass -File desktop\build.ps1` | `Badminton HUD.zip` | NPU → GPU → CPU |
| Intel / AMD PCs | the same with `-X64` | `Badminton HUD x64.zip` | GPU → CPU |

- Both are the same program and the same page; the x64 package leaves out Qualcomm's files and the NPU's TrackNet file (561 MB instead of 739 MB unzipped). NPUs of AMD and Intel are not used.
- The program (`desktop/*.cs`, compiled with the C# compiler that is part of Windows) serves the built page on `localhost:47815`, shows it in a WebView2 window and runs the models on the NPU with ONNX Runtime + Qualcomm's QNN provider. It runs natively on ARM64 because of `supportedArchitectures` in `app.manifest`.
- The page asks `/npu/info`; if there is an NPU, *Compute* offers it and finding the shuttle uses it. Order: NPU → GPU (WebGPU) → CPU. Pictures and results are exchanged in memory that the page and the program share (WebView2 shared buffer); `/npu/run` only says which part. Up to 3 runs are handed over at once, so that the NPU never waits for the next picture. Without the program's window (`--serve`) the numbers go through `/npu/run` itself, which takes longer than the NPU needs.
- Preparing a model for the NPU is slow the first time; the result is kept in `%LOCALAPPDATA%\BadmintonHUD\npu`. Saved projects are in the same folder (`browser`), and `log.txt` says what happened.
- `check-npu.bat` measures the NPU and compares it with the CPU. `--test-cpu --runtime=<folder with an x64 onnxruntime.dll>` tries the NPU path on a PC without one.
- The NPU gets its own TrackNet file (`desktop/models`, 32-bit, 27 channels), the one that was measured on the Surface.

## Code layout

| folder | what |
|---|---|
| `src/calibration` | court dimensions/lines, 4-point homography (DLT), image↔court mapping; camera moves: `scan.ts` reads the video, `align.ts` compares the pictures, `moves.ts` gives the calibration for each frame |
| `src/analysis` | keyframe interpolation, smoothing, distance, shuttle speed, shot detection |
| `src/tracking` | detectors (MediaPipe, YOLOX via ONNX Runtime Web), quality presets, tiling, clothing-colour signatures, court-space tracker (`people.ts`, `assign.ts`, `tracker.ts`), tracking loop; shuttle finding (`shuttle.ts`, `shuttlePath.ts`, `ours.ts` = without other courts) |
| `cuda-tracker` | offline tracker for NVIDIA GPUs (Python + onnxruntime-gpu), older tracking logic |
| `src/hud` | canvas HUD: rings, tags/health, shuttle trail, panels, mini map |
| `src/video` | frame numbers and seeking; `reader.ts` decodes MP4 / MOV files (H.264, H.265) one picture after the other with WebCodecs for tracking, finding and the camera check, and falls back to seeking for anything else |
| `src/export` | `video.ts` decodes, draws and encodes picture by picture with WebCodecs, `mp4.ts` writes the MP4 file (length and index at the front); `recorder.ts` records WebM with MediaRecorder |
| `src/editor` | scene composition + editor-only overlays |
| `src/components` | React UI panels and timeline |
| `src/i18n.ts` | all interface texts in English, Korean and Chinese (the type check fails if one is missing) |

## CUDA tracker (NVIDIA PC)

`cuda-tracker/` (not yet tested on Windows / NVIDIA; no inertia or gap bridging, unlike the browser tracker) processes a whole video on an NVIDIA GPU, reading frames in order (no seeking), and writes the keyframes into a project file.

1. In the editor: calibrate the court, then **Save project** (.json).
2. On the NVIDIA PC: double-click `cuda-tracker/setup.bat` once (needs Python 3.12 and an up-to-date NVIDIA driver; CUDA and cuDNN come as pip packages).
3. Double-click `cuda-tracker/track.bat`, drag in the video and the project .json, pick 1 fast / 2 accurate / 3 extreme.
4. In the editor: open the same video, **Load project** → `*_tracked.json`.

| quality | model | frames | passes per frame |
|---|---|---|---|
| fast | YOLOX-s | every 2nd | 1 (whole court) |
| accurate | YOLOX-l | every | 1–3 columns |
| extreme | YOLOX-x | every | whole court + columns + 2 rows of tiles + mirrored columns |

Command line: `python track_players.py VIDEO PROJECT.json --quality extreme [--device cuda|trt|cpu] [--start S --end S] [--debug-video check.mp4]`. The models download automatically on first use.

## Notes / limits

- **Shuttle speed is an estimate**: one camera cannot see depth. The four court points give the position of the camera, and between two hits only one flight with gravity and air drag fits the picture (`src/analysis/trajectory.ts`). The speed of a shot is the one right after the hit. Court points that are 6 px off change it by about 8 %, 12 px by 15 %; a missed hit can make it very wrong. The part of the court that lies outside the 4 points is extrapolated, so a few px at a point become many at the other end: pick a set of points that spreads as far as possible. Cropped videos may have no usable camera: then only a rough speed is shown and no kind of shot.
- **Auto shot count** uses the keys marked as hits. Without any marks it counts direction reversals of the shuttle along the court (≥1.5 m), which only works with a high camera.
- **MP4 export** copies AAC sound from the video as it is and encodes any other sound again. It uses the encoder of the graphics card, or the processor if that fails.
- **WebM export** runs in real time, so a slow machine drops frames. MediaRecorder's WebM files have no duration in their header, so some players can't seek them. Remux with `ffmpeg -i in.webm -c copy out.webm` if needed.
- **Variable-frame-rate phone videos** are handled by time (frame = time × fps), so a frame step can occasionally repeat or skip a source frame.
