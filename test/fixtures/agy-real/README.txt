Real agy 1.5.19 output captured on 2026-11-28 (Windows). Usernames in paths are replaced with "fixture".

quota.*            agy -p "Say hi" --output-format json --mode plan --model gemini-4-neon-high, exit 3,
                   while the Gemini 5-hour quota was used up.
quota-stream.*     The same prompt sent as stream-json on stdin (--input-format/--output-format stream-json), exit 3.
stream-success.*   A one-line question sent as stream-json on stdin to claude-sonnet-5-5-low, exit 0.
plan-question.*    agy -p "-" --mode plan --output-format json, exit 0 and status SUCCESS: a question and an offer
                   to "write an implementation plan for you to approve" instead of an answer.
