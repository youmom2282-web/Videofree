---
name: Video clip segmentation preference
description: The user's initial product direction for how long videos become short clips.
---

The user chose splitting videos into clips of a selected duration, rather than finding AI highlights or cutting at scene changes.

**Why:** The initial request described turning a long uploaded video into separate mini videos, and the user selected fixed clip length as the first behavior.

**How to apply:** Preserve duration-based splitting when extending the editing flow. Ask before replacing it with semantic highlight detection or scene-based cuts.

**FFmpeg lesson:** Forced keyframes alone may not make the segment muxer cut on time when B-frame decode timestamps land just before the target. A small `segment_time_delta` avoids merged segments; for a freeze insertion, normalize to a known frame rate, select one frame, then loop it for the insertion duration.

**Why:** Encoded test videos showed missed segment boundaries without a timestamp delta, and padding a single selected frame did not keep the final composite visually frozen.

**How to apply:** When changing FFmpeg splitting or freeze-frame composition, test the generated segment count and durations, then compare frames during the pause and confirm source audio resumes afterward.
