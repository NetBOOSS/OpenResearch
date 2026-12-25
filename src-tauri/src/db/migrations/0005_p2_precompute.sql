-- 二期前置改造 D1：页级文本缓存（paper_pages）。
-- 打开文献时前端把 pdf.js 抽取、规整后的每页文本回传落库；
-- text_hash 记录内容指纹，同页内容没变就不重写。主键即 (paper_id, page_no) 索引。

CREATE TABLE paper_pages (
    paper_id INTEGER NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
    page_no INTEGER NOT NULL,
    text TEXT NOT NULL,
    text_hash TEXT NOT NULL,
    PRIMARY KEY (paper_id, page_no)
);
