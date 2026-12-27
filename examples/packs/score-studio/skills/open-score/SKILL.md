---
name: open-score
description: Open a prepared score folder in Glimmervoid Display to edit MIDI notes and chords alongside video and original sheet music.
---

From this skill directory run `node serve.mjs /absolute/project [ /absolute/draft-directory ]` in the background with Node 24.
Read the first JSON line and show a Display page element with its numeric port and height 1190.
Keep the server alive during editing. Stop it when the session no longer needs the preview.

The default draft directory is .score-studio inside the project. Use an explicit directory to resume an existing draft.
Read current.json before working on the arrangement and again after a notification. Its changed list is relative to
the source. Preserve current.json and revisions/ when replacing a preview. Each save writes a JSON and MIDI pair.
A notification only asks you to check the latest revision.

## Prepared project

- One MP4 or WebM containing the original mix and optional English captions.vtt.
- score.json with title, ppq, tempo (quarter notes per minute), bars ({name, beats, unit default 4}),
  tracks ({name, color, channel, program, voice}), and notes ({integer id, track index, tick, pitch, length in ticks, velocity}).
  Optional pianoSound is original, felt, grand or electric.
- samples.json maps sample names to [sample rate, scale, base64 mono signed 16-bit little-endian PCM].
  Piano uses MIDI root numbers as keys and optional matching felt/, grand/ or electric/ banks.
  Bass uses bass and longbass, pizz uses pizz and drums use hat and snare. Voice names are lowercase.
- staves.svg is a static engraving with g.system groups. Each playable .note links to the source
  via data-id, data-on and data-off in ticks. Tied fragments can share an id.
- layout.json holds one entry per measure with zero-based system index, viewBox [x,y,width,height],
  x, x2, y, base and beats (ordered [absolute tick, x] anchors in engraving coordinates).
