/**
 * 临时文献库：用 node:sqlite 在 /tmp 下建一个与一期 0001_init.sql 相同 schema 的库并播种几篇文献。
 * 不碰 owner 的真实数据库。
 */
import { mkdirSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export const SCHEMA = `
CREATE TABLE collections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    parent_id INTEGER REFERENCES collections(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE papers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    collection_id INTEGER REFERENCES collections(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    authors TEXT NOT NULL DEFAULT '',
    year INTEGER,
    journal TEXT NOT NULL DEFAULT '',
    remarks TEXT NOT NULL DEFAULT '',
    file_path TEXT NOT NULL UNIQUE,
    file_hash TEXT NOT NULL UNIQUE,
    file_size INTEGER NOT NULL,
    current_page INTEGER NOT NULL DEFAULT 1,
    total_pages INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_papers_collection ON papers(collection_id);
CREATE TABLE notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    paper_id INTEGER NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
    page INTEGER NOT NULL,
    pos_x REAL NOT NULL DEFAULT 0,
    pos_y REAL NOT NULL DEFAULT 0,
    color TEXT NOT NULL DEFAULT '#ffd54a',
    content TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

const PAPERS = [
  {
    title: "Attention Is All You Need",
    authors: "Ashish Vaswani; Noam Shazeer; Niki Parmar",
    year: 2017,
    journal: "NeurIPS",
    file_path: "papers/1706.03762.pdf",
    total_pages: 15,
    remarks: "Transformer 原文，位置编码那节要重读。",
  },
  {
    title: "BERT: Pre-training of Deep Bidirectional Transformers for Language Understanding",
    authors: "Jacob Devlin; Ming-Wei Chang; Kenton Lee",
    year: 2019,
    journal: "NAACL",
    file_path: "papers/1810.04805.pdf",
    total_pages: 16,
    remarks: "",
  },
  {
    title: "Generative Adversarial Nets",
    authors: "Ian Goodfellow; Jean Pouget-Abadie",
    year: 2014,
    journal: "NeurIPS",
    file_path: "papers/1406.2661.pdf",
    total_pages: 9,
    remarks: "",
  },
  {
    title: "Deep Residual Learning for Image Recognition",
    authors: "Kaiming He; Xiangyu Zhang; Shaoqing Ren; Jian Sun",
    year: 2016,
    journal: "CVPR",
    file_path: "papers/1512.03385.pdf",
    total_pages: 12,
    remarks: "残差连接的消融实验在表 2。",
  },
  {
    title: "Neural Architectures for Named Entity Recognition",
    authors: "Guillaume Lample; Miguel Ballesteros; Sandeep Subramanian",
    year: 2016,
    journal: "NAACL",
    file_path: "papers/1603.01360.pdf",
    total_pages: 10,
    remarks: "",
  },
];

const COLLECTIONS = [
  { name: "机器学习", papers: [0, 1, 2, 3] },
  { name: "序列标注", papers: [4] },
];

/** 建库（先删旧的），返回 { path, db }。 */
export function createTempLibrary(dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const path = `${dir}/library.db`;
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  const insertPaper = db.prepare(
    "INSERT INTO papers (title, authors, year, journal, remarks, file_path, file_hash, file_size, total_pages) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const ids = PAPERS.map((paper, index) =>
    Number(
      insertPaper.run(
        paper.title,
        paper.authors,
        paper.year,
        paper.journal,
        paper.remarks,
        paper.file_path,
        `hash-${index}`,
        100000 + index,
        paper.total_pages,
      ).lastInsertRowid,
    ),
  );
  const insertCollection = db.prepare("INSERT INTO collections (name) VALUES (?)");
  for (const collection of COLLECTIONS) {
    const id = Number(insertCollection.run(collection.name).lastInsertRowid);
    const memberIds = ids.filter((_, index) => collection.papers.includes(index));
    const placeholders = memberIds.map(() => "?").join(", ");
    db.prepare(`UPDATE papers SET collection_id = ? WHERE id IN (${placeholders})`).run(
      id,
      ...memberIds,
    );
  }
  db.prepare(
    "INSERT INTO notes (paper_id, page, pos_x, pos_y, content) VALUES (?, 5, 0.2, 0.3, ?)",
  ).run(ids[3], "残差网络在 ImageNet 上的 top-1 错误率见表 2。");
  return { path, db, paperIds: ids, papers: PAPERS };
}
