-- 二期前置改造 D2：FTS5 全文检索数据层（标题 / 作者 / 期刊 / 备注 / 笔记文本）。
--
-- 中文分词结论（对比实验见 docs/reports/P2-前置改造-验收报告.md 与 search.rs 的固化测试）：
-- unicode61 直接吃原文时，整段中文是一个 token，查「段内的词」会整段miss；
-- 所以写入前先用 fts_bigram 标量函数（Rust 注册，见 search.rs）把中日韩连续段
-- 切成两字 bigram、以空格分隔，unicode61 只负责按空白分词。查询走同一函数，
-- 一样的 bigram 序列按 FTS5 短语匹配，命中即原文含该连续片段。
--
-- 触发器负责增量同步（UPDATE 触发器只盯会进索引的列，阅读进度等更新不触发）；
-- 存量行在建表后一次性回填。fts_bigram 必须先注册（run_migrations 里完成），
-- 这里和触发器才能引用它。

CREATE VIRTUAL TABLE papers_fts USING fts5(
    title, authors, journal, remarks,
    tokenize = 'unicode61'
);

CREATE VIRTUAL TABLE notes_fts USING fts5(
    content,
    tokenize = 'unicode61'
);

-- 存量数据回填（触发器只管建好之后的增量）。
INSERT INTO papers_fts(rowid, title, authors, journal, remarks)
SELECT id, fts_bigram(title), fts_bigram(authors), fts_bigram(journal), fts_bigram(remarks)
FROM papers;

INSERT INTO notes_fts(rowid, content)
SELECT id, fts_bigram(content) FROM notes;

-- ---------- papers 增删改同步 ----------
CREATE TRIGGER papers_fts_ai AFTER INSERT ON papers BEGIN
    INSERT INTO papers_fts(rowid, title, authors, journal, remarks)
    VALUES (new.id, fts_bigram(new.title), fts_bigram(new.authors),
            fts_bigram(new.journal), fts_bigram(new.remarks));
END;

CREATE TRIGGER papers_fts_ad AFTER DELETE ON papers BEGIN
    DELETE FROM papers_fts WHERE rowid = old.id;
END;

CREATE TRIGGER papers_fts_au AFTER UPDATE OF title, authors, journal, remarks ON papers BEGIN
    DELETE FROM papers_fts WHERE rowid = old.id;
    INSERT INTO papers_fts(rowid, title, authors, journal, remarks)
    VALUES (new.id, fts_bigram(new.title), fts_bigram(new.authors),
            fts_bigram(new.journal), fts_bigram(new.remarks));
END;

-- ---------- notes 增删改同步 ----------
CREATE TRIGGER notes_fts_ai AFTER INSERT ON notes BEGIN
    INSERT INTO notes_fts(rowid, content) VALUES (new.id, fts_bigram(new.content));
END;

CREATE TRIGGER notes_fts_ad AFTER DELETE ON notes BEGIN
    DELETE FROM notes_fts WHERE rowid = old.id;
END;

CREATE TRIGGER notes_fts_au AFTER UPDATE OF content ON notes BEGIN
    DELETE FROM notes_fts WHERE rowid = old.id;
    INSERT INTO notes_fts(rowid, content) VALUES (new.id, fts_bigram(new.content));
END;
