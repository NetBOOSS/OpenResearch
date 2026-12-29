-- 五期 P5B2/D1（owner 反馈 4）：备注的来源一侧。
-- 译文侧（并排译文栏里）加的备注存的都是原文口径的锚，事后分不出是在哪一侧加的。
-- original = 在原文上加的；translated = 在译文栏里加的。存量备注一律按原文（默认值回填）。
ALTER TABLE notes ADD COLUMN side TEXT NOT NULL DEFAULT 'original'
    CHECK (side IN ('original', 'translated'));
