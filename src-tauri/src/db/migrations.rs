//! Schema 迁移。新增迁移时在 [`MIGRATIONS`] 末尾追加 `(版本号, SQL)`，
//! 版本号严格递增且不改动历史条目，保证已建库平滑升级。

use rusqlite::Connection;

/// 已固化的迁移列表：`(版本号, SQL 批)`。
pub const MIGRATIONS: &[(i64, &str)] = &[
    (1, include_str!("migrations/0001_init.sql")),
    (2, include_str!("migrations/0002_model_providers.sql")),
    (3, include_str!("migrations/0003_m5_ai.sql")),
    // 0004 留给会话阶段；0005 起是二期前置改造。
    (5, include_str!("migrations/0005_p2_precompute.sql")),
    (6, include_str!("migrations/0006_p2_fts.sql")),
    (7, include_str!("migrations/0007_agent_state.sql")),
    (8, include_str!("migrations/0008_agent_sessions.sql")),
    (9, include_str!("migrations/0009_p2c_provider_limits.sql")),
    (10, include_str!("migrations/0010_bridge_audit.sql")),
    (11, include_str!("migrations/0011_message_backend.sql")),
    (12, include_str!("migrations/0012_provider_presets.sql")),
    (13, include_str!("migrations/0013_r4_scope_anchors.sql")),
    (14, include_str!("migrations/0014_r5_message_images.sql")),
    (
        15,
        include_str!("migrations/0015_r5_session_permission.sql"),
    ),
    (
        16,
        include_str!("migrations/0016_p4_brain.sql"),
    ),
    (
        17,
        include_str!("migrations/0017_p4_m1_queue.sql"),
    ),
    (
        18,
        include_str!("migrations/0018_p5ux1_name_zh.sql"),
    ),
    (
        19,
        include_str!("migrations/0019_p5_reextract_replace.sql"),
    ),
    // 五期 P5B2：备注的来源一侧（D1）、书签中文译名缓存（D2）。
    (
        20,
        include_str!("migrations/0020_p5b2_note_side.sql"),
    ),
    (
        21,
        include_str!("migrations/0021_p5b2_outline_zh.sql"),
    ),
    (
        22,
        include_str!("migrations/0022_p5b3_entity_first_seen_page.sql"),
    ),
    (23, include_str!("migrations/0023_p5e2_outline_digest.sql")),
    // 五期 E-2 返修：要点缓存行记下丢掉的条目（P5E2/F8）。
    (24, include_str!("migrations/0024_p5e2_digest_dropped.sql")),
    // v0.4.3 C 线：缓存行带上 schema 版本与「数据与结果」两列（第 5 条）。
    (25, include_str!("migrations/0025_v043c_digest_datasets.sql")),
    // v0.4.7 验收修复：要点缓存行记「读者点了手动抽取」（自动生成关着时也认领）。
    (26, include_str!("migrations/0026_v047_digest_manual.sql")),
];

/// 把所有未应用的迁移依次应用到数据库。重复调用是幂等的。
pub fn run_migrations(conn: &Connection) -> Result<(), rusqlite::Error> {
    // 0006 的回填和触发器要在 SQL 里做中文预分词：先注册 fts_bigram 标量函数，
    // 才能执行那批 SQL。所有连接（应用、联调桥、测试）都从这里过一遍。
    crate::search::register_bigram_function(conn)?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS schema_migrations (
             version INTEGER PRIMARY KEY,
             applied_at TEXT NOT NULL DEFAULT (datetime('now'))
         );",
    )?;

    let applied: Vec<i64> = {
        let mut stmt = conn.prepare("SELECT version FROM schema_migrations")?;
        let rows = stmt.query_map([], |row| row.get(0))?;
        rows.collect::<Result<Vec<i64>, _>>()?
    };

    for &(version, sql) in MIGRATIONS {
        if applied.contains(&version) {
            continue;
        }
        // Mutex<Connection> 场景拿不到 &mut，用 unchecked_transaction（语义同事务）。
        let tx = conn.unchecked_transaction()?;
        tx.execute_batch(sql)?;
        tx.execute(
            "INSERT INTO schema_migrations(version) VALUES (?1)",
            [version],
        )?;
        tx.commit()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    /// 每个测试独立的临时库文件路径。
    fn temp_db() -> PathBuf {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("test.db");
        // tempdir 在闭包返回后被清理，这里保留到进程退出即可（测试文件极小）。
        std::mem::forget(dir);
        path
    }

    fn table_names(conn: &Connection) -> Vec<String> {
        let mut stmt = conn
            .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
            .expect("prepare");
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .expect("query");
        rows.map(|r| r.expect("row")).collect()
    }

    #[test]
    fn migrations_are_idempotent_and_create_all_tables() {
        let path = temp_db();
        let conn = Connection::open(&path).expect("open");

        run_migrations(&conn).expect("first run");
        run_migrations(&conn).expect("second run must not error");

        let tables = table_names(&conn);
        for expected in [
            "collections",
            "papers",
            "notes",
            "chat_messages",
            "settings",
            "schema_migrations",
            // 二期前置改造（0005/0006）。
            "paper_pages",
            "papers_fts",
            "notes_fts",
        ] {
            assert!(
                tables.iter().any(|t| t == expected),
                "missing table {expected}"
            );
        }
    }

    #[test]
    fn migrations_record_version_once() {
        let path = temp_db();
        let conn = Connection::open(&path).expect("open");

        run_migrations(&conn).expect("first run");
        run_migrations(&conn).expect("second run");

        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM schema_migrations WHERE version = 1",
                [],
                |r| r.get(0),
            )
            .expect("query");
        assert_eq!(count, 1, "version 1 should be recorded exactly once");
    }

    #[test]
    fn papers_table_has_required_columns() {
        let path = temp_db();
        let conn = Connection::open(&path).expect("open");
        run_migrations(&conn).expect("run");

        let mut stmt = conn.prepare("PRAGMA table_info(papers)").expect("prepare");
        let columns: Vec<String> = stmt
            .query_map([], |row| row.get::<_, String>(1))
            .expect("query")
            .map(|r| r.expect("row"))
            .collect();

        for expected in [
            "id",
            "collection_id",
            "title",
            "authors",
            "year",
            "journal",
            "remarks",
            "file_path",
            "file_hash",
            "file_size",
            "current_page",
            "total_pages",
            "created_at",
            "updated_at",
        ] {
            assert!(
                columns.iter().any(|c| c == expected),
                "papers missing column {expected}"
            );
        }
    }

    #[test]
    fn foreign_key_cascade_on_papers_deletes_notes() {
        let path = temp_db();
        let conn = Connection::open(&path).expect("open");
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("pragma");
        run_migrations(&conn).expect("run");

        conn.execute_batch(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size)
                 VALUES (1, 't', 'papers/a.pdf', 'hash-a', 1);
             INSERT INTO notes(paper_id, page, content) VALUES (1, 1, 'note');
             DELETE FROM papers WHERE id = 1;",
        )
        .expect("seed");

        let notes_left: i64 = conn
            .query_row("SELECT COUNT(*) FROM notes", [], |r| r.get(0))
            .expect("query");
        assert_eq!(
            notes_left, 0,
            "notes should cascade-delete with their paper"
        );
    }

    /// 二期前置改造的验收口径：带着数据的旧库升级。先只建到 0003（老版本的库），
    /// 写入文献与备注，再跑全量迁移——0006 要把存量行回填进 FTS，之后中英文
    /// 关键词立刻可查；再跑一遍迁移也不多不少、不重复回填。
    #[test]
    fn upgrading_a_populated_v3_database_backfills_fts_and_replays_cleanly() {
        let path = temp_db();
        let conn = Connection::open(&path).expect("open");

        // 老库：只有 0001–0003，且已有数据。
        conn.execute_batch(
            "CREATE TABLE schema_migrations (
                 version INTEGER PRIMARY KEY,
                 applied_at TEXT NOT NULL DEFAULT (datetime('now'))
             );",
        )
        .expect("migration bookkeeping");
        for &(version, sql) in MIGRATIONS.iter().take(3) {
            conn.execute_batch(sql).expect("apply old migration");
            conn.execute(
                "INSERT INTO schema_migrations(version) VALUES (?1)",
                [version],
            )
            .expect("record version");
        }
        conn.execute_batch(
            "INSERT INTO papers(id, title, remarks, file_path, file_hash, file_size)
             VALUES (1, '基于深度学习的文本检索', '存量备注', 'papers/a.pdf', 'h1', 1);
             INSERT INTO notes(paper_id, page, content) VALUES (1, 2, '存量笔记：注意力的实现');",
        )
        .expect("seed v3 data");

        run_migrations(&conn).expect("upgrade");
        let hits = crate::search::search(&conn, "文本检索", 10).expect("search");
        assert_eq!(hits.len(), 1, "存量标题应被回填进索引：{hits:?}");
        assert_eq!(hits[0].field, "title");
        let hits = crate::search::search(&conn, "注意力", 10).expect("search");
        assert_eq!(hits.len(), 1, "存量笔记应被回填进索引：{hits:?}");
        assert_eq!(hits[0].field, "note");

        // 重放：版本表不多记，索引不重复（同词命中数不变）。
        run_migrations(&conn).expect("replay");
        let versions: i64 = conn
            .query_row("SELECT COUNT(*) FROM schema_migrations", [], |r| r.get(0))
            .expect("count");
        assert_eq!(versions, MIGRATIONS.len() as i64);
        assert_eq!(
            crate::search::search(&conn, "文本检索", 10)
                .expect("search")
                .len(),
            1
        );
    }

    /// C1 的验收口径：带着一期数据的 0007 库升级到 0008。一期的 default 历史按文献
    /// 回填成「历史会话」，pi 的压缩状态键跟着换；重放一遍什么都不变。
    #[test]
    fn upgrading_a_populated_v7_database_backfills_history_sessions() {
        let path = temp_db();
        let conn = Connection::open(&path).expect("open");

        // 老库：建到 0007，两篇文献各有一段 default 历史，其中一篇有压缩状态。
        // 外键先关着，好种一条文献已不在的孤儿消息（id=4）：升级时应当清掉而不是卡住。
        conn.execute_batch(
            "CREATE TABLE schema_migrations (
                 version INTEGER PRIMARY KEY,
                 applied_at TEXT NOT NULL DEFAULT (datetime('now'))
             );",
        )
        .expect("migration bookkeeping");
        // 0006 的回填与触发器要用 fts_bigram：手动应用老迁移前先注册。
        crate::search::register_bigram_function(&conn).expect("register fts_bigram");
        for &(version, sql) in MIGRATIONS.iter().take(6) {
            conn.execute_batch(sql).expect("apply old migration");
            conn.execute(
                "INSERT INTO schema_migrations(version) VALUES (?1)",
                [version],
            )
            .expect("record version");
        }
        conn.execute_batch(
            "PRAGMA foreign_keys = OFF;
             INSERT INTO papers(id, title, file_path, file_hash, file_size)
             VALUES (1, '第一篇', 'papers/a.pdf', 'h1', 1), (2, '第二篇', 'papers/b.pdf', 'h2', 1);
             INSERT INTO chat_messages(id, paper_id, session_id, role, content, reasoning)
                 VALUES (1, 1, 'default', 'user', '问题一', ''),
                        (2, 1, 'default', 'assistant', '回答一', '思考'),
                        (3, 2, 'default', 'user', '问题二', ''),
                        (4, 99, 'default', 'user', '孤儿', '');
             INSERT INTO agent_session_state(session_id, summary, covered_count, baseline_tokens, baseline_message_count)
                 VALUES ('paper-1', '已有摘要', 2, 3000, 2);",
        )
        .expect("seed v7 data");
        // 与应用的 db::open 一致：迁移在外键约束开着的情况下执行。
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("pragma");

        run_migrations(&conn).expect("upgrade");

        // 每篇有历史的文献一个「历史会话」；没历史的文献不建。
        let sessions: Vec<(i64, Option<i64>, String, String)> = conn
            .prepare("SELECT id, paper_id, kind, title FROM chat_sessions ORDER BY id")
            .expect("prepare")
            .query_map([], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
            })
            .expect("query")
            .collect::<Result<Vec<_>, _>>()
            .expect("rows");
        assert_eq!(sessions.len(), 2, "只有两篇有历史的文献建会话");
        assert!(sessions.iter().all(|s| s.2 == "paper" && s.3 == "历史会话"));
        let session_of = |paper_id: i64| {
            sessions
                .iter()
                .find(|s| s.1 == Some(paper_id))
                .expect("paper session")
                .0
        };
        let (paper1_session, paper2_session) = (session_of(1), session_of(2));

        // 消息挪进了各自的会话，default 不复存在；行号原样，孤儿消息随搬表清掉。
        let message_ids: Vec<(i64, i64)> = conn
            .prepare("SELECT id, session_id FROM chat_messages ORDER BY id")
            .expect("prepare")
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .expect("query")
            .collect::<Result<Vec<_>, _>>()
            .expect("rows");
        assert_eq!(
            message_ids,
            vec![
                (1, paper1_session),
                (2, paper1_session),
                (3, paper2_session)
            ]
        );

        // 压缩状态键从 paper-1 换成了会话 id，摘要还在（续接用）。
        let state: (String, i64) = conn
            .query_row(
                "SELECT summary, baseline_tokens FROM agent_session_state WHERE session_id = ?1",
                [paper1_session.to_string()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .expect("state moved");
        assert_eq!(state, ("已有摘要".to_string(), 3000));

        // 重放（把 0008 的 SQL 原样再跑两遍）：不报错、不多建会话、不丢消息、键不串位。
        let v8 = MIGRATIONS
            .iter()
            .find(|m| m.0 == 8)
            .expect("0008 registered")
            .1;
        conn.execute_batch(v8).expect("replay");
        conn.execute_batch(v8).expect("replay twice");
        let sessions_after: i64 = conn
            .query_row("SELECT COUNT(*) FROM chat_sessions", [], |r| r.get(0))
            .expect("count");
        assert_eq!(sessions_after, 2);
        let after: Vec<(i64, i64)> = conn
            .prepare("SELECT id, session_id FROM chat_messages ORDER BY id")
            .expect("prepare")
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .expect("query")
            .collect::<Result<Vec<_>, _>>()
            .expect("rows");
        assert_eq!(after, message_ids);
        let states: Vec<String> = conn
            .prepare("SELECT session_id FROM agent_session_state")
            .expect("prepare")
            .query_map([], |row| row.get(0))
            .expect("query")
            .collect::<Result<Vec<_>, _>>()
            .expect("rows");
        assert_eq!(states, vec![paper1_session.to_string()]);
    }

    /// 空库直接建到 0008：chat_messages 的 paper_id 可空（工作台会话）、tool_calls 列在。
    #[test]
    fn fresh_database_has_session_columns() {
        let path = temp_db();
        let conn = Connection::open(&path).expect("open");
        run_migrations(&conn).expect("run");

        let columns: Vec<String> = conn
            .prepare("PRAGMA table_info(chat_messages)")
            .expect("prepare")
            .query_map([], |row| row.get::<_, String>(1))
            .expect("query")
            .map(|r| r.expect("row"))
            .collect();
        assert!(columns.iter().any(|c| c == "tool_calls"));
        let notnull: i64 = conn
            .query_row(
                "SELECT [notnull] FROM pragma_table_info('chat_messages') WHERE name = 'paper_id'",
                [],
                |r| r.get(0),
            )
            .expect("pragma");
        assert_eq!(notnull, 0, "paper_id 应可空（工作台会话）");

        // 工作台会话可以写消息（paper_id 为 NULL 不违反外键）。
        conn.execute_batch(
            "INSERT INTO chat_sessions(paper_id, kind, title) VALUES (NULL, 'workspace', '工作台');
             INSERT INTO chat_messages(paper_id, session_id, role, content)
             SELECT s.paper_id, s.id, 'user', '你好'
             FROM chat_sessions s WHERE s.kind = 'workspace';",
        )
        .expect("workspace insert");

        // 消息同时挂文献和会话两张表的外键（删文献、删会话都会级联清掉消息）。
        let foreign_tables: Vec<String> = conn
            .prepare("PRAGMA foreign_key_list(chat_messages)")
            .expect("prepare")
            .query_map([], |row| row.get(2))
            .expect("query")
            .collect::<Result<Vec<_>, _>>()
            .expect("rows");
        assert!(
            foreign_tables.contains(&"papers".to_string()),
            "{foreign_tables:?}"
        );
        assert!(
            foreign_tables.contains(&"chat_sessions".to_string()),
            "{foreign_tables:?}"
        );
    }

    /// model_providers 上 C6 的两列（名字、是否非空）。
    fn provider_limit_columns(conn: &Connection) -> Vec<(String, i64)> {
        conn.prepare("PRAGMA table_info(model_providers)")
            .expect("prepare")
            .query_map([], |row| {
                Ok((row.get::<_, String>(1)?, row.get::<_, i64>(3)?))
            })
            .expect("query")
            .collect::<Result<Vec<_>, _>>()
            .expect("rows")
            .into_iter()
            .filter(|(name, _)| name == "context_window" || name == "max_output_tokens")
            .collect()
    }

    /// C6 的验收口径：带着数据的 0008 库升级到 0009——存量配置的两个新列都是 NULL（按缺省），
    /// 别的字段原样；再跑一遍迁移什么都不变。
    #[test]
    fn upgrading_a_v8_database_adds_nullable_provider_limits() {
        let path = temp_db();
        let conn = Connection::open(&path).expect("open");
        conn.execute_batch(
            "CREATE TABLE schema_migrations (
                 version INTEGER PRIMARY KEY,
                 applied_at TEXT NOT NULL DEFAULT (datetime('now'))
             );",
        )
        .expect("migration bookkeeping");
        // 0006 的回填与触发器要用 fts_bigram：手动应用老迁移前先注册。
        crate::search::register_bigram_function(&conn).expect("register fts_bigram");
        for &(version, sql) in MIGRATIONS.iter().take(7) {
            conn.execute_batch(sql).expect("apply old migration");
            conn.execute(
                "INSERT INTO schema_migrations(version) VALUES (?1)",
                [version],
            )
            .expect("record version");
        }
        assert!(
            provider_limit_columns(&conn).is_empty(),
            "0008 还没有这两列"
        );
        conn.execute_batch(
            "INSERT INTO model_providers(name, provider_type, base_url, api_key, model, is_active)
             VALUES ('旧配置', 'splash', 'http://127.0.0.1:18000/v1', '', 'old-model', 1);",
        )
        .expect("seed v8 data");

        run_migrations(&conn).expect("upgrade");

        let columns = vec![
            ("context_window".to_string(), 0),
            ("max_output_tokens".to_string(), 0),
        ];
        assert_eq!(provider_limit_columns(&conn), columns, "两列都在、都可空");
        let provider = crate::provider::get_active_provider(&conn)
            .expect("active")
            .expect("配置");
        assert_eq!(provider.model, "old-model");
        assert_eq!(
            (provider.context_window, provider.max_output_tokens),
            (None, None)
        );

        run_migrations(&conn).expect("replay");
        assert_eq!(provider_limit_columns(&conn), columns);
    }

    /// 空库直接建到 0009：同样两列、同样可空。
    #[test]
    fn fresh_database_has_nullable_provider_limits() {
        let path = temp_db();
        let conn = Connection::open(&path).expect("open");
        run_migrations(&conn).expect("run");
        assert_eq!(
            provider_limit_columns(&conn),
            vec![
                ("context_window".to_string(), 0),
                ("max_output_tokens".to_string(), 0)
            ]
        );
    }

    /// model_providers 的一整行（按 id 取），用来比对升级前后是否原样。
    fn provider_row(
        conn: &Connection,
        id: i64,
    ) -> (
        String,
        String,
        String,
        String,
        i64,
        Option<i64>,
        Option<i64>,
        String,
        String,
    ) {
        conn.query_row(
            "SELECT name, provider_type, base_url, model, is_active, context_window, max_output_tokens,
                    created_at, updated_at
             FROM model_providers WHERE id = ?1",
            [id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                    row.get(7)?,
                    row.get(8)?,
                ))
            },
        )
        .expect("provider row")
    }

    /// R2/T2 的验收口径：带着数据的 0011 库升级到 0012。存量配置一行都不丢、一字都不改
    /// （含使用中标记和两个限额）；升级后四种新类型存得进去，乱写的类型照样被拒；重放不变。
    #[test]
    fn upgrading_a_v11_database_keeps_providers_and_accepts_new_types() {
        let path = temp_db();
        let conn = Connection::open(&path).expect("open");
        conn.execute_batch(
            "CREATE TABLE schema_migrations (
                 version INTEGER PRIMARY KEY,
                 applied_at TEXT NOT NULL DEFAULT (datetime('now'))
             );",
        )
        .expect("migration bookkeeping");
        // 0006 的回填与触发器要用 fts_bigram：手动应用老迁移前先注册。
        crate::search::register_bigram_function(&conn).expect("register fts_bigram");
        let v11 = MIGRATIONS
            .iter()
            .position(|m| m.0 == 11)
            .expect("0011 registered")
            + 1;
        for &(version, sql) in MIGRATIONS.iter().take(v11) {
            conn.execute_batch(sql).expect("apply old migration");
            conn.execute(
                "INSERT INTO schema_migrations(version) VALUES (?1)",
                [version],
            )
            .expect("record version");
        }
        // 两条存量：一条在用、带限额、时间戳不是缺省（owner 真实库里的 Splash 配置就长这样）；
        // 一条是已退役的 ollama 类型，升级后要还能读出来。
        conn.execute_batch(
            "INSERT INTO model_providers(id, name, provider_type, base_url, api_key, model, is_active,
                                          context_window, max_output_tokens, created_at, updated_at)
             VALUES (5, '本地 Splash', 'splash', 'http://127.0.0.1:18000/v1', '', 'unsloth/Qwen4-35B', 1,
                     65536, 8192, '2026-10-01 08:00:00', '2026-10-02 09:30:00'),
                    (7, '旧 Ollama', 'ollama', 'http://localhost:11434/v1', '', 'qwen3:8b', 0,
                     NULL, NULL, '2026-10-03 10:00:00', '2026-10-03 10:00:00');",
        )
        .expect("seed v11 data");
        let before = (provider_row(&conn, 5), provider_row(&conn, 7));
        // 升级前 CHECK 只认老的 6 种：新类型存不进去。
        assert!(
            conn.execute(
                "INSERT INTO model_providers(name, provider_type, base_url, api_key, model)
                 VALUES ('早了', 'moonshot', 'https://api.moonshot.cn/v1', 'k', 'kimi-k3.1-pro')",
                [],
            )
            .is_err(),
            "0011 的库不该接受 moonshot"
        );

        run_migrations(&conn).expect("upgrade");

        assert_eq!(
            (provider_row(&conn, 5), provider_row(&conn, 7)),
            before,
            "存量配置原样"
        );
        assert_eq!(
            conn.query_row(
                "SELECT api_key FROM model_providers WHERE id = 7",
                [],
                |r| r.get::<_, String>(0)
            )
            .expect("key"),
            "",
            "api_key 列也在"
        );
        let active = crate::provider::get_active_provider(&conn)
            .expect("active")
            .expect("使用中的配置还在");
        assert_eq!((active.id, active.model.as_str()), (5, "unsloth/Qwen4-35B"));
        assert_eq!(
            (active.context_window, active.max_output_tokens),
            (Some(65536), Some(8192))
        );

        // 四种新类型都存得进去；乱写的类型被拒；老类型照旧。
        for (i, provider_type) in [
            "moonshot",
            "qwen",
            "siliconflow",
            "openrouter",
            "ollama",
            "custom",
        ]
        .into_iter()
        .enumerate()
        {
            conn.execute(
                "INSERT INTO model_providers(name, provider_type, base_url, api_key, model)
                 VALUES (?1, ?2, 'https://example.com/v1', 'k', 'm')",
                rusqlite::params![format!("新类型{i}"), provider_type],
            )
            .unwrap_or_else(|e| panic!("{provider_type} 应当能存：{e}"));
        }
        assert!(
            conn.execute(
                "INSERT INTO model_providers(name, provider_type, base_url, api_key, model)
                 VALUES ('乱写', 'bogus', 'https://example.com/v1', 'k', 'm')",
                [],
            )
            .is_err(),
            "未知类型要被拒"
        );
        assert_eq!(
            crate::provider::list_providers(&conn).expect("list").len(),
            8
        );

        // 重放：不报错、不多记版本、行不变。
        run_migrations(&conn).expect("replay");
        let versions: i64 = conn
            .query_row("SELECT COUNT(*) FROM schema_migrations", [], |r| r.get(0))
            .expect("count");
        assert_eq!(versions, MIGRATIONS.len() as i64);
        assert_eq!(
            (provider_row(&conn, 5), provider_row(&conn, 7)),
            before,
            "重放后存量配置还是原样"
        );
        assert_eq!(
            crate::provider::list_providers(&conn).expect("list").len(),
            8
        );
    }

    /// R4/T2 的验收口径：带着数据的 0012 库升级到 0013。旧备注（只有 page + 比例坐标）
    /// 回填成位置锚；会话按 kind 回填作用域（paper→document、workspace→software）；
    /// 底色表的 CHECK 拦住四色之外的值；run_migrations 再跑一遍不多不少。
    #[test]
    fn upgrading_a_v12_database_backfills_anchors_and_session_scope() {
        let path = temp_db();
        let conn = Connection::open(&path).expect("open");
        conn.execute_batch(
            "CREATE TABLE schema_migrations (
                 version INTEGER PRIMARY KEY,
                 applied_at TEXT NOT NULL DEFAULT (datetime('now'))
             );",
        )
        .expect("migration bookkeeping");
        crate::search::register_bigram_function(&conn).expect("register fts_bigram");
        let v12 = MIGRATIONS
            .iter()
            .position(|m| m.0 == 12)
            .expect("0012 registered")
            + 1;
        for &(version, sql) in MIGRATIONS.iter().take(v12) {
            conn.execute_batch(sql).expect("apply old migration");
            conn.execute(
                "INSERT INTO schema_migrations(version) VALUES (?1)",
                [version],
            )
            .expect("record version");
        }
        conn.execute_batch(
            "PRAGMA foreign_keys = ON;
             INSERT INTO papers(id, title, file_path, file_hash, file_size)
             VALUES (1, 't', 'papers/a.pdf', 'h', 1);
             INSERT INTO notes(paper_id, page, pos_x, pos_y, color, content)
             VALUES (1, 2, 0.3, 0.4, '#ffd54a', '旧的位置备注');
             INSERT INTO chat_sessions(id, paper_id, kind, title) VALUES
                 (1, 1, 'paper', '文献会话'),
                 (2, NULL, 'workspace', '工作台会话');",
        )
        .expect("seed v12 data");

        run_migrations(&conn).expect("upgrade");

        // 旧备注 → 位置锚；坐标与内容原样；文字锚字段为空。
        let note: (String, f64, f64, Option<i64>, String) = conn
            .query_row(
                "SELECT anchor_type, pos_x, pos_y, text_start, text_quote FROM notes WHERE id = 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .expect("note");
        assert_eq!(
            note,
            ("position".to_string(), 0.3, 0.4, None, String::new())
        );

        // 会话作用域回填：paper → document（沿用 paper_id），workspace → software。
        let scopes: Vec<(i64, String, Option<i64>)> = conn
            .prepare("SELECT id, scope, collection_id FROM chat_sessions ORDER BY id")
            .expect("prepare")
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .expect("query")
            .collect::<Result<Vec<_>, _>>()
            .expect("rows");
        assert_eq!(
            scopes,
            vec![
                (1, "document".to_string(), None),
                (2, "software".to_string(), None)
            ]
        );

        // 底色表：四色之一能存，乱写的颜色与作用域都被 CHECK 拦下。
        conn.execute(
            "INSERT INTO highlights(paper_id, page, color, text_start, text_end, text_quote)
             VALUES (1, 2, 'green', 4, 20, 'basis')",
            [],
        )
        .expect("insert highlight");
        assert!(
            conn.execute(
                "INSERT INTO highlights(paper_id, page, color, text_start, text_end)
                 VALUES (1, 2, 'magenta', 0, 5)",
                [],
            )
            .is_err(),
            "四色之外要被拒"
        );
        assert!(
            conn.execute(
                "INSERT INTO chat_sessions(paper_id, kind, title, scope)
                 VALUES (NULL, 'workspace', 'x', 'galaxy')",
                [],
            )
            .is_err(),
            "未知作用域要被拒"
        );
        assert!(
            conn.execute(
                "INSERT INTO notes(paper_id, page, anchor_type, content)
                 VALUES (1, 1, 'marginalia', 'x')",
                [],
            )
            .is_err(),
            "未知锚型要被拒"
        );

        // 幂等：版本表只记一次 13，再跑一遍什么都不变。
        run_migrations(&conn).expect("replay");
        let versions: i64 = conn
            .query_row("SELECT COUNT(*) FROM schema_migrations", [], |r| r.get(0))
            .expect("count");
        assert_eq!(versions, MIGRATIONS.len() as i64);
        let scopes_after: Vec<String> = conn
            .prepare("SELECT scope FROM chat_sessions ORDER BY id")
            .expect("prepare")
            .query_map([], |r| r.get(0))
            .expect("query")
            .collect::<Result<Vec<_>, _>>()
            .expect("rows");
        assert_eq!(
            scopes_after,
            vec!["document".to_string(), "software".to_string()]
        );

        // 目录级会话可以落库（collection_id 外键有效）。
        conn.execute_batch(
            "INSERT INTO collections(id, name) VALUES (9, '知识图谱');
             INSERT INTO chat_sessions(paper_id, kind, title, scope, collection_id)
             VALUES (NULL, 'workspace', '目录会话', 'directory', 9);",
        )
        .expect("directory session");
        let bound: Option<i64> = conn
            .query_row(
                "SELECT collection_id FROM chat_sessions WHERE scope = 'directory'",
                [],
                |r| r.get(0),
            )
            .expect("bound");
        assert_eq!(bound, Some(9));
    }

    /// R5-A/A3 的验收口径：带着数据的 0013 库升级到 0014。旧消息原样还在，新加的两列
    /// （images / images_seen）取默认值；新消息可以带图片存取；run_migrations 再跑一遍
    /// 不多不少。
    #[test]
    fn upgrading_a_v13_database_adds_image_columns() {
        let path = temp_db();
        let conn = Connection::open(&path).expect("open");
        conn.execute_batch(
            "CREATE TABLE schema_migrations (
                 version INTEGER PRIMARY KEY,
                 applied_at TEXT NOT NULL DEFAULT (datetime('now'))
             );",
        )
        .expect("migration bookkeeping");
        crate::search::register_bigram_function(&conn).expect("register fts_bigram");
        let v13 = MIGRATIONS
            .iter()
            .position(|m| m.0 == 13)
            .expect("0013 registered")
            + 1;
        for &(version, sql) in MIGRATIONS.iter().take(v13) {
            conn.execute_batch(sql).expect("apply old migration");
            conn.execute(
                "INSERT INTO schema_migrations(version) VALUES (?1)",
                [version],
            )
            .expect("record version");
        }
        conn.execute_batch(
            "INSERT INTO chat_sessions(id, paper_id, kind, title) VALUES
                 (1, NULL, 'workspace', '升级前的工作台会话');
             INSERT INTO chat_messages(session_id, role, content) VALUES
                 (1, 'user', '升级前的提问'),
                 (1, 'assistant', '升级前的回答');",
        )
        .expect("seed v13 data");

        run_migrations(&conn).expect("upgrade");

        // 旧消息：正文原样，两列取默认值（没有图片；images_seen = 1）。
        let old: Vec<(String, String, i64)> = conn
            .prepare("SELECT content, images, images_seen FROM chat_messages ORDER BY id")
            .expect("prepare")
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .expect("query")
            .collect::<Result<Vec<_>, _>>()
            .expect("rows");
        assert_eq!(
            old,
            vec![
                ("升级前的提问".to_string(), String::new(), 1),
                ("升级前的回答".to_string(), String::new(), 1)
            ]
        );

        // 幂等：版本表只记一次 14，再跑一遍什么都不变。
        run_migrations(&conn).expect("replay");
        let versions: i64 = conn
            .query_row("SELECT COUNT(*) FROM schema_migrations", [], |r| r.get(0))
            .expect("count");
        assert_eq!(versions, MIGRATIONS.len() as i64);
    }

    /// R5-A/A4 的验收口径：带着会话的 0014 库升级到 0015。老会话的 permission 是 NULL
    /// （跟设置里的默认档，行为与原来一致）；能存四档之一，别的值被约束挡住。
    #[test]
    fn upgrading_a_v14_database_adds_the_session_permission_column() {
        let path = temp_db();
        let conn = Connection::open(&path).expect("open");
        conn.execute_batch(
            "CREATE TABLE schema_migrations (
                 version INTEGER PRIMARY KEY,
                 applied_at TEXT NOT NULL DEFAULT (datetime('now'))
             );",
        )
        .expect("migration bookkeeping");
        crate::search::register_bigram_function(&conn).expect("register fts_bigram");
        let v14 = MIGRATIONS
            .iter()
            .position(|m| m.0 == 14)
            .expect("0014 registered")
            + 1;
        for &(version, sql) in MIGRATIONS.iter().take(v14) {
            conn.execute_batch(sql).expect("apply old migration");
            conn.execute(
                "INSERT INTO schema_migrations(version) VALUES (?1)",
                [version],
            )
            .expect("record version");
        }
        conn.execute_batch(
            "INSERT INTO chat_sessions(id, paper_id, kind, title) VALUES
                 (1, NULL, 'workspace', '升级前的工作台会话');",
        )
        .expect("seed v14 data");

        run_migrations(&conn).expect("upgrade");

        // 老会话：没有单独选过档（NULL）。
        let old: Option<Option<String>> = conn
            .query_row(
                "SELECT permission FROM chat_sessions WHERE id = 1",
                [],
                |r| r.get(0),
            )
            .expect("old session");
        assert_eq!(old, None);

        // 四档都能存；五档之外的值被列约束挡住。
        for level in ["ask", "accept_edits", "approve_for_me", "full_access"] {
            conn.execute(
                "UPDATE chat_sessions SET permission = ?1 WHERE id = 1",
                [level],
            )
            .unwrap_or_else(|e| panic!("存 {level}：{e}"));
        }
        conn.execute(
            "UPDATE chat_sessions SET permission = NULL WHERE id = 1",
            [],
        )
        .expect("回到跟默认档");
        let rejected = conn.execute(
            "UPDATE chat_sessions SET permission = 'yolo' WHERE id = 1",
            [],
        );
        assert!(rejected.is_err(), "约束之外的值不该存得进去");

        // 幂等：版本表只记一次 15，再跑一遍什么都不变。
        run_migrations(&conn).expect("replay");
        let versions: i64 = conn
            .query_row("SELECT COUNT(*) FROM schema_migrations", [], |r| r.get(0))
            .expect("count");
        assert_eq!(versions, MIGRATIONS.len() as i64);
    }

    /// 四期 S1 的验收口径：带着文献的 0015 库升级到 0016。三张 kg_* 表建出来，
    /// 实体按 (paper_id, name_norm) 去重、关系按归一谓词去重；删文献级联清掉
    /// 三张表；run_migrations 再跑一遍不多不少。
    #[test]
    fn upgrading_a_v15_database_adds_knowledge_graph_tables() {
        let path = temp_db();
        let conn = Connection::open(&path).expect("open");
        conn.execute_batch(
            "CREATE TABLE schema_migrations (
                 version INTEGER PRIMARY KEY,
                 applied_at TEXT NOT NULL DEFAULT (datetime('now'))
             );",
        )
        .expect("migration bookkeeping");
        crate::search::register_bigram_function(&conn).expect("register fts_bigram");
        let v15 = MIGRATIONS
            .iter()
            .position(|m| m.0 == 15)
            .expect("0015 registered")
            + 1;
        for &(version, sql) in MIGRATIONS.iter().take(v15) {
            conn.execute_batch(sql).expect("apply old migration");
            conn.execute(
                "INSERT INTO schema_migrations(version) VALUES (?1)",
                [version],
            )
            .expect("record version");
        }
        conn.execute_batch(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size)
             VALUES (1, '老论文', 'papers/a.pdf', 'h', 1);",
        )
        .expect("seed v15 data");

        run_migrations(&conn).expect("upgrade");

        // 升级后即可落图谱数据：同义谓词（采用/使用）与同名实体（大小写差异）都合并。
        conn.execute_batch(
            "INSERT INTO kg_entities(id, paper_id, name, name_norm, first_seen_segment)
             VALUES (1, 1, 'R-GCN', 'rgcn', 1), (2, 1, 'Knowledge Graph', 'knowledgegraph', 2);
             INSERT INTO kg_relations(paper_id, subject_id, object_id, predicate, predicate_norm,
                                     confidence, source_segment, source_page)
             VALUES (1, 1, 2, '使用', '使用', 0.9, 1, 1);",
        )
        .expect("seed kg data");
        let dup_entity = conn.execute(
            "INSERT INTO kg_entities(paper_id, name, name_norm)
             VALUES (1, 'r-gcn', 'rgcn')",
            [],
        );
        assert!(dup_entity.is_err(), "同名实体不该存两份");
        let dup_relation = conn.execute(
            "INSERT INTO kg_relations(paper_id, subject_id, object_id, predicate, predicate_norm,
                                     confidence, source_segment, source_page)
             VALUES (1, 1, 2, '采用', '使用', 0.8, 3, 2)",
            [],
        );
        assert!(dup_relation.is_err(), "归一后同谓词的三元组不该存两份");
        let bad_confidence = conn.execute(
            "INSERT INTO kg_relations(paper_id, subject_id, object_id, predicate, predicate_norm,
                                     confidence, source_segment, source_page)
             VALUES (1, 1, 2, '属于', '属于', 1.5, 4, 2)",
            [],
        );
        assert!(bad_confidence.is_err(), "置信度超出 0~1 要被拒");
        let bad_status = conn.execute(
            "INSERT INTO kg_runs(paper_id, fingerprint, status)
             VALUES (1, 'fp', 'paused')",
            [],
        );
        assert!(bad_status.is_err(), "状态取值要被约束挡住");

        // 删文献：三张表一起清。
        conn.execute("DELETE FROM papers WHERE id = 1", [])
            .expect("delete paper");
        for table in ["kg_entities", "kg_relations", "kg_runs"] {
            let left: i64 = conn
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
                .expect("count");
            assert_eq!(left, 0, "{table} 应随文献级联删除");
        }

        // 幂等：版本表只记一次 16，再跑一遍什么都不变。
        run_migrations(&conn).expect("replay");
        let versions: i64 = conn
            .query_row("SELECT COUNT(*) FROM schema_migrations", [], |r| r.get(0))
            .expect("count");
        assert_eq!(versions, MIGRATIONS.len() as i64);
    }

    /// 四期 M1 的验收口径：带着图谱数据的 0016 库升级到 0017。队列表建出来、
    /// 状态机与手动标记的约束生效；三元组的 run_id 列可写可空；删文献级联清队列；
    /// 重放不多不少。
    #[test]
    fn upgrading_a_v16_database_adds_the_extraction_queue() {
        let path = temp_db();
        let conn = Connection::open(&path).expect("open");
        conn.execute_batch("PRAGMA foreign_keys = ON;").expect("pragma");
        conn.execute_batch(
            "CREATE TABLE schema_migrations (
                 version INTEGER PRIMARY KEY,
                 applied_at TEXT NOT NULL DEFAULT (datetime('now'))
             );",
        )
        .expect("migration bookkeeping");
        crate::search::register_bigram_function(&conn).expect("register fts_bigram");
        let v16 = MIGRATIONS
            .iter()
            .position(|m| m.0 == 16)
            .expect("0016 registered")
            + 1;
        for &(version, sql) in MIGRATIONS.iter().take(v16) {
            conn.execute_batch(sql).expect("apply old migration");
            conn.execute(
                "INSERT INTO schema_migrations(version) VALUES (?1)",
                [version],
            )
            .expect("record version");
        }
        conn.execute_batch(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size)
             VALUES (1, '老论文', 'papers/a.pdf', 'h', 1);
             INSERT INTO kg_entities(id, paper_id, name, name_norm) VALUES (1, 1, 'R-GCN', 'rgcn');
             INSERT INTO kg_runs(id, paper_id, fingerprint, status) VALUES (3, 1, 'fp-old', 'done');
             INSERT INTO kg_relations(paper_id, subject_id, object_id, predicate, predicate_norm,
                                     source_segment, source_page)
             VALUES (1, 1, 1, '使用', '使用', 1, 1);",
        )
        .expect("seed v16 data");

        run_migrations(&conn).expect("upgrade");

        // 旧三元组的 run_id 是 NULL（不知道出自哪一批）；新行可以指向批次。
        let legacy: Option<i64> = conn
            .query_row("SELECT run_id FROM kg_relations WHERE id = 1", [], |r| r.get(0))
            .expect("legacy run_id");
        assert_eq!(legacy, None);
        conn.execute(
            "UPDATE kg_relations SET run_id = 3 WHERE id = 1",
            [],
        )
        .expect("point at run");

        // 队列：一篇一行；状态机四档能存，乱写被拒；手动标记可存。
        conn.execute_batch(
            "INSERT INTO kg_queue(paper_id, status, manual) VALUES (1, 'pending', 1);
             UPDATE kg_queue SET status = 'running', started_at = datetime('now') WHERE paper_id = 1;
             UPDATE kg_queue SET status = 'done', finished_at = datetime('now'),
                     attempts = 1, last_fingerprint = 'fp-old' WHERE paper_id = 1;"
        )
        .expect("queue lifecycle");
        let dup = conn.execute(
            "INSERT INTO kg_queue(paper_id) VALUES (1)",
            [],
        );
        assert!(dup.is_err(), "一篇只占一个队列位");
        let bad_status = conn.execute(
            "INSERT INTO kg_queue(paper_id, status) VALUES (2, 'paused')",
            [],
        );
        assert!(bad_status.is_err(), "状态机之外的值要被拒");
        let bad_run = conn.execute(
            "UPDATE kg_relations SET run_id = 99 WHERE id = 1",
            [],
        );
        assert!(bad_run.is_err(), "run_id 指向不存在的批次要被拒");

        // 0018 的列在（默认空串；五期 UX1/G3）。
        let zh: (String,) = conn
            .query_row(
                "SELECT name_zh FROM kg_entities WHERE paper_id = 1 AND name_norm = 'rgcn'",
                [],
                |r| Ok((r.get(0)?,)),
            )
            .expect("name_zh");
        assert_eq!(zh.0, "");

        // 0019 的列在：已有三元组默认没有人工编辑标记（不按置信度回填；五期返修）。
        let edited: (i64,) = conn
            .query_row("SELECT edited FROM kg_relations WHERE id = 1", [], |r| Ok((r.get(0)?,)))
            .expect("edited");
        assert_eq!(edited.0, 0, "历史行不带人工编辑标记");

        // 删文献：队列随行级联清空。
        conn.execute("DELETE FROM papers WHERE id = 1", [])
            .expect("delete paper");
        let left: i64 = conn
            .query_row("SELECT COUNT(*) FROM kg_queue", [], |r| r.get(0))
            .expect("count");
        assert_eq!(left, 0);

        // 幂等：版本表只记一次 17。
        run_migrations(&conn).expect("replay");
        let versions: i64 = conn
            .query_row("SELECT COUNT(*) FROM schema_migrations", [], |r| r.get(0))
            .expect("count");
        assert_eq!(versions, MIGRATIONS.len() as i64);
    }

    /// 五期 P5B3/E5 的验收口径：带着图谱数据的 0019 库升级到 0022。实体补
    /// first_seen_page 列并回填：优先同段三元组的页，没有同段的退到涉及它的最小页，
    /// 孤儿实体退默认 1；重放迁移不多不少。
    #[test]
    fn upgrading_a_v19_database_backfills_entity_first_seen_page() {
        let path = temp_db();
        let conn = Connection::open(&path).expect("open");
        conn.execute_batch("PRAGMA foreign_keys = ON;").expect("pragma");
        conn.execute_batch(
            "CREATE TABLE schema_migrations (
                 version INTEGER PRIMARY KEY,
                 applied_at TEXT NOT NULL DEFAULT (datetime('now'))
             );",
        )
        .expect("migration bookkeeping");
        crate::search::register_bigram_function(&conn).expect("register fts_bigram");
        let v19 = MIGRATIONS
            .iter()
            .position(|m| m.0 == 19)
            .expect("0019 registered")
            + 1;
        for &(version, sql) in MIGRATIONS.iter().take(v19) {
            conn.execute_batch(sql).expect("apply old migration");
            conn.execute(
                "INSERT INTO schema_migrations(version) VALUES (?1)",
                [version],
            )
            .expect("record version");
        }
        conn.execute_batch(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size)
             VALUES (1, '老论文', 'papers/a.pdf', 'h', 1);
             INSERT INTO kg_entities(id, paper_id, name, name_norm, first_seen_segment)
             VALUES (1, 1, 'R-GCN', 'rgcn', 4),
                    (2, 1, 'message passing', 'messagepassing', 99),
                    (3, 1, 'FB15k-237', 'fb15k237', 9),
                    (4, 1, 'Solo', 'solo', 7);
             INSERT INTO kg_relations(id, paper_id, subject_id, object_id, predicate, predicate_norm,
                                     source_segment, source_page)
             VALUES (1, 1, 1, 2, '使用', '使用', 4, 2),
                    (2, 1, 1, 3, '评估于', '评估于', 9, 5);",
        )
        .expect("seed v19 data");
        let before: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('kg_entities') WHERE name = 'first_seen_page'",
                [],
                |r| r.get(0),
            )
            .expect("column count");
        assert_eq!(before, 0, "0019 还没有 first_seen_page 列");

        run_migrations(&conn).expect("upgrade");

        let page_of = |id: i64| -> i64 {
            conn.query_row(
                "SELECT first_seen_page FROM kg_entities WHERE id = ?1",
                [id],
                |r| r.get(0),
            )
            .expect("first_seen_page")
        };
        assert_eq!(page_of(1), 2, "同段号（seg 4）三元组的页");
        assert_eq!(page_of(2), 2, "没有同段三元组：取涉及该实体的最小 source_page");
        assert_eq!(page_of(3), 5, "同段号（seg 9）三元组的页");
        assert_eq!(page_of(4), 1, "孤儿实体退默认 1");

        let index: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_kg_entities_paper_first_page'",
                [],
                |r| r.get(0),
            )
            .expect("index");
        assert_eq!(index, 1, "按篇 + 页码的索引建出来");

        // 回放：版本表只记一次 22，回填值不变。
        run_migrations(&conn).expect("replay");
        let versions: i64 = conn
            .query_row("SELECT COUNT(*) FROM schema_migrations", [], |r| r.get(0))
            .expect("count");
        assert_eq!(versions, MIGRATIONS.len() as i64);
        assert_eq!(page_of(1), 2);
    }

    /// 五期 P5B2/D1 的验收口径：带着存量备注的 0019 库升过 0020。存量备注（位置锚、
    /// 文字锚各一）一律按「原文」回填；新列只认 original / translated（CHECK 生效）；重放不多记。
    #[test]
    fn upgrading_a_v19_database_marks_existing_notes_as_original() {
        let path = temp_db();
        let conn = Connection::open(&path).expect("open");
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("pragma");
        conn.execute_batch(
            "CREATE TABLE schema_migrations (
                 version INTEGER PRIMARY KEY,
                 applied_at TEXT NOT NULL DEFAULT (datetime('now'))
             );",
        )
        .expect("migration bookkeeping");
        crate::search::register_bigram_function(&conn).expect("register fts_bigram");
        let v19 = MIGRATIONS
            .iter()
            .position(|m| m.0 == 19)
            .expect("0019 registered")
            + 1;
        for &(version, sql) in MIGRATIONS.iter().take(v19) {
            conn.execute_batch(sql).expect("apply old migration");
            conn.execute(
                "INSERT INTO schema_migrations(version) VALUES (?1)",
                [version],
            )
            .expect("record version");
        }
        conn.execute_batch(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size)
             VALUES (1, '老论文', 'papers/a.pdf', 'h', 1);
             INSERT INTO notes(paper_id, page, anchor_type, content)
                 VALUES (1, 2, 'position', '存量位置备注');
             INSERT INTO notes(paper_id, page, anchor_type, content, text_start, text_end, text_quote)
                 VALUES (1, 3, 'text', '存量文字备注', 4, 9, 'attention');",
        )
        .expect("seed v19 data");

        run_migrations(&conn).expect("upgrade");

        let sides: Vec<String> = conn
            .prepare("SELECT side FROM notes ORDER BY id")
            .expect("prepare")
            .query_map([], |row| row.get(0))
            .expect("query")
            .collect::<Result<Vec<_>, _>>()
            .expect("rows");
        assert_eq!(
            sides,
            ["original", "original"],
            "存量备注一律按原文（不管锚型）"
        );

        // 新列可写 translated；CHECK 挡住两档之外的值。
        conn.execute(
            "INSERT INTO notes(paper_id, page, anchor_type, content, side)
             VALUES (1, 4, 'text', '译文侧加的', 'translated')",
            [],
        )
        .expect("translated side");
        let side: String = conn
            .query_row("SELECT side FROM notes WHERE page = 4", [], |r| r.get(0))
            .expect("side");
        assert_eq!(side, "translated");
        let bad = conn.execute("UPDATE notes SET side = 'weird' WHERE id = 1", []);
        assert!(bad.is_err(), "CHECK 生效：只认 original / translated");

        // 幂等：重放一遍版本表不多记。
        run_migrations(&conn).expect("replay");
        let versions: i64 = conn
            .query_row("SELECT COUNT(*) FROM schema_migrations", [], |r| r.get(0))
            .expect("count");
        assert_eq!(versions, MIGRATIONS.len() as i64);
    }

    /// 五期 P5B2/D2 的验收口径：带着数据的 0019 库升过 0021，书签中文译名缓存表建出来。
    /// 标题哈希是主键（同一个标题只占一行）；表不按文献分区（删文献不影响）；应用里的
    /// 哈希函数存进去的行，按同一个标题的另一种空白写法也查得到；重放不多记。
    #[test]
    fn upgrading_a_v19_database_adds_the_outline_zh_cache() {
        let path = temp_db();
        let conn = Connection::open(&path).expect("open");
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("pragma");
        conn.execute_batch(
            "CREATE TABLE schema_migrations (
                 version INTEGER PRIMARY KEY,
                 applied_at TEXT NOT NULL DEFAULT (datetime('now'))
             );",
        )
        .expect("migration bookkeeping");
        crate::search::register_bigram_function(&conn).expect("register fts_bigram");
        let v19 = MIGRATIONS
            .iter()
            .position(|m| m.0 == 19)
            .expect("0019 registered")
            + 1;
        for &(version, sql) in MIGRATIONS.iter().take(v19) {
            conn.execute_batch(sql).expect("apply old migration");
            conn.execute(
                "INSERT INTO schema_migrations(version) VALUES (?1)",
                [version],
            )
            .expect("record version");
        }
        conn.execute_batch(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size)
             VALUES (1, '老论文', 'papers/a.pdf', 'h', 1);
             INSERT INTO notes(paper_id, page, content) VALUES (1, 2, '存量笔记');",
        )
        .expect("seed v19 data");

        run_migrations(&conn).expect("upgrade");

        assert!(
            table_names(&conn).iter().any(|table| table == "outline_zh"),
            "0019 的库升级后要有 outline_zh 表"
        );
        conn.execute_batch(
            "INSERT INTO outline_zh(title_hash, title, zh) VALUES ('h1', 'Related Work', '相关工作');",
        )
        .expect("seed cache row");
        let dup = conn.execute(
            "INSERT INTO outline_zh(title_hash, title, zh) VALUES ('h1', 'Related Work', '别的译法')",
            [],
        );
        assert!(dup.is_err(), "标题哈希是主键：同一个标题只占一行");
        let null_zh = conn.execute(
            "INSERT INTO outline_zh(title_hash, title, zh) VALUES ('h2', 'X', NULL)",
            [],
        );
        assert!(null_zh.is_err(), "译名列非空");

        // 不按文献分区：删掉文献，缓存行还在（别的论文里同一个标题还要用）。
        conn.execute("DELETE FROM papers WHERE id = 1", [])
            .expect("delete paper");
        let left: i64 = conn
            .query_row("SELECT COUNT(*) FROM outline_zh", [], |r| r.get(0))
            .expect("count");
        assert_eq!(left, 1);

        // 应用里的哈希函数：换一种空白写法算出同一个键，按它查得到刚存的那行。
        conn.execute(
            "INSERT OR REPLACE INTO outline_zh(title_hash, title, zh) VALUES (?1, 'Experiments', '实验')",
            [crate::outline_zh::title_hash(" Experiments ")],
        )
        .expect("store with app hash");
        let found: String = conn
            .query_row(
                "SELECT zh FROM outline_zh WHERE title_hash = ?1",
                [crate::outline_zh::title_hash("Experiments")],
                |r| r.get(0),
            )
            .expect("row by another spelling");
        assert_eq!(found, "实验");

        // 幂等：重放一遍版本表不多记。
        run_migrations(&conn).expect("replay");
        let versions: i64 = conn
            .query_row("SELECT COUNT(*) FROM schema_migrations", [], |r| r.get(0))
            .expect("count");
        assert_eq!(versions, MIGRATIONS.len() as i64);
    }

    /// 五期 E-2 返修（P5E2/F8）的验收口径：带着要点的 0023 库升过 0024，要点缓存表多出
    /// dropped_json 一列；存量行的小结和要点原样，丢的条目从空数组开始；重放不多出列。
    #[test]
    fn upgrading_a_v23_database_adds_the_dropped_column() {
        let path = temp_db();
        let conn = Connection::open(&path).expect("open");
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .expect("pragma");
        conn.execute_batch(
            "CREATE TABLE schema_migrations (
                 version INTEGER PRIMARY KEY,
                 applied_at TEXT NOT NULL DEFAULT (datetime('now'))
             );",
        )
        .expect("migration bookkeeping");
        crate::search::register_bigram_function(&conn).expect("register fts_bigram");
        let v23 = MIGRATIONS
            .iter()
            .position(|m| m.0 == 23)
            .expect("0023 registered")
            + 1;
        for &(version, sql) in MIGRATIONS.iter().take(v23) {
            conn.execute_batch(sql).expect("apply old migration");
            conn.execute(
                "INSERT INTO schema_migrations(version) VALUES (?1)",
                [version],
            )
            .expect("record version");
        }
        conn.execute_batch(
            "INSERT INTO papers(id, title, file_path, file_hash, file_size)
             VALUES (1, '老论文', 'papers/a.pdf', 'h', 1);
             INSERT INTO outline_digest(paper_id, section_key, title, fingerprint, paragraphs_json,
                                        summary, points_json, status)
             VALUES (1, '0', 'Introduction', 'fp', '[\"正文\"]', '存量小结',
                     '[{\"text\":\"存量要点\",\"source\":1}]', 'done');",
        )
        .expect("seed v23 data");

        run_migrations(&conn).expect("upgrade");

        let row: (String, String, String, String) = conn
            .query_row(
                "SELECT summary, points_json, status, dropped_json FROM outline_digest WHERE paper_id = 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .expect("row");
        assert_eq!(
            row,
            (
                "存量小结".to_string(),
                "[{\"text\":\"存量要点\",\"source\":1}]".to_string(),
                "done".to_string(),
                "[]".to_string(),
            ),
            "存量行原样，丢的条目从空数组开始"
        );

        // 幂等：重放一遍，这一列只有一个。
        run_migrations(&conn).expect("replay");
        let mut stmt = conn
            .prepare("SELECT name FROM pragma_table_info('outline_digest')")
            .expect("prepare");
        let columns: Vec<String> = stmt
            .query_map([], |r| r.get(0))
            .expect("columns")
            .collect::<Result<_, _>>()
            .expect("column names");
        assert_eq!(
            columns
                .iter()
                .filter(|name| name.as_str() == "dropped_json")
                .count(),
            1
        );
    }
}
