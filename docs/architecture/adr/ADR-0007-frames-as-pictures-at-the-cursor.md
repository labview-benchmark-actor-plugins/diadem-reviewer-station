# ADR-0007: Show the frame at the cursor as a picture, not as a video

- Status: Accepted
- Date: 2026-12-04
- Traces to: DRS-REQ-015

## Context

LBA writes one PNG per written frame. Its frames do not come at a constant
rate:
- ffmpeg runs in passthrough mode, so it writes only the frames the grabber
  delivered and adds no copies to hold a rate
  (`ext-v2.0.1:src/capturePlatform.ts:46-55`);
- `captureMaxFps` caps the rate, 12 by default, at least 1 and with no upper
  limit; the host's ingest rate sets the rest
  (`ext-v2.0.1:src/capturePlatform.ts:31-44`);
- the ring may defer or lose a frame, which then has a packet and no PNG
  (`ext-v2.0.1:src/captureAssemble.ts:116-118`).

The correlator shows the frame the red line is on. For a marker it takes the
nearest frame and admits it only within 200 ms
(`ext-v2.0.1:src/captureMarkers.ts:16`,
`ext-v2.0.1:experiments/mprr-capture-ring/frame-correlator.mjs:288-298`).

DIAdem offers two ways to show images next to curves:
- **Video.** A VIEW video area plays a video file in step with the cursor. It
  plays at one frame rate from one start time, set in the dialog box or taken
  from a video channel (DIAdem help:
  `DlgView/DlgView/VIEW_Video_SyncProp_Dialog.htm`, "Video: Synchronization"),
  and it needs the codec the video was encoded with
  (`GenView/genview/VIEW_video_format.htm`, "Requirements for Playing Videos in
  DIAdem VIEW").
- **Graphic.** A VIEW graphic area shows one image file
  (`GenView/genview/VIEW_Picture.htm`). A script sets the file through the
  picture object's `FileName` property
  (`Scriptview/properties/VIEW_property_FileName_IToPictureInt.htm`,
  "Property: FileName for Picture"). The `OnCursorChanged` event runs a user
  command each time the cursor moves and passes it the cursor object
  (`Scriptview/events/VIEW_events_CursorChanged.htm`).

## Decision

1. Area 7 of the review layout (ADR-0006) is a graphic area.
2. A user command on `OnCursorChanged` reads the cursor's X, finds the latest
   frame with `Written` = 1 whose `Time_s` is at or before X, and sets the
   picture's `FileName` to that frame's PNG in the LBA run folder
   (`lba_run_dir`, read-only).
3. A text box under the picture shows the frame's index, its `Time_s`, the
   distance from the cursor in ms, whether the frame is timed by its arrival
   (`ArrivalTimed`), and, when it differs, the index and distance of the
   nearest frame on either side.
4. Before the first frame the picture is empty. Past the last frame it holds
   the last frame and the text says how far past it the cursor is.

The rule is causal: the picture is what was on the screen at the cursor's
instant, as far as the capture knows. The correlator's nearest-frame rule can
show a frame grabbed after the instant; for a cause-and-effect review across
DETT events and VISA calls, the station does not.

## Consequences

- Every written frame is reachable at its own grab time; no frame is
  duplicated or dropped to fit a rate.
- The picture follows the cursor only as fast as DIAdem loads a PNG on each
  cursor event. That speed is not documented; DRS-REQ-015's laptop test
  measures it on a real run.
- A marker's own frame comes from LBA's `imageGrab` (ADR-0008). The two rules
  can name different frames for the same instant, and the text box shows the
  difference.

## Alternatives

- **Encode the PNGs to a video and use DIAdem's video area.** Rejected: one
  frame rate cannot place variable-rate frames at their grab times, the
  encoding adds a lossy step, and the result depends on an installed codec.
  It becomes right if LBA ever records at a constant rate.
- **Nearest frame within 200 ms, as in the correlator.** Rejected as the default
  for the reason above. The station shows the nearest frame's distance in the
  text box, so the correlator's answer stays visible.
- **The image TDMS frames as a channel.** Rejected: one frame per second at
  most, and DIAdem shows them as pixel numbers (ADR-0002).
