---
description: More quality-loop rounds on a stopped run; your notes become a criterion for that run
argument-hint: "<run-id> [notes]"
---
Read the bowerbird-quality-loop skill (.pi/skills/bowerbird-quality-loop/SKILL.md) and follow its "/refine" section.

Run: $1
Notes: ${@:2}

Run `node tools/bowerbird.mjs refine $1 <notes>` with the notes as plain words (they become one run-only [must] criterion; leave them out if there are none), then `node tools/bowerbird.mjs loop-status $1`, and continue the loop until it says STOP. If no run id was given, ask the user which run (the run ids are the folder names in runs/).
