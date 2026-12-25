//! 数据库连接与迁移执行。
//!
//! 迁移机制：`schema_migrations` 表记录已应用的版本号，
//! [`run_migrations`] 按版本号升序应用未执行的迁移，重复调用幂等。

pub mod migrations;

use std::ops::{Deref, DerefMut};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, MutexGuard};

use rusqlite::Connection;

/// 打开（或创建）库文件连接，并启用外键约束。
pub fn open(path: &Path) -> Result<Connection, rusqlite::Error> {
    let conn = Connection::open(path)?;
    conn.execute_batch("PRAGMA foreign_keys = ON;")?;
    Ok(conn)
}

/// 没有线程拿着锁。
const NO_HOLDER: usize = 0;

/// 数据库句柄：一把互斥锁包着连接，外加一道「不可重入」的防线。
///
/// `std` 的锁不可重入。同一线程拿着锁、在锁里又调了一个会加锁的函数，就会永远等下去；
/// 期间别的线程也拿不到锁，整个应用跟着卡死。这种错编译器和 clippy 都看不出来。
/// 所以 [`Db::lock`] 在同一个线程再次来拿同一把锁时直接报出来：调试构建当场 panic
/// （带出错的调用位置），发布构建返回 [`DbError::Reentrant`] 而不是挂起。
pub struct Db {
    inner: Mutex<Connection>,
    /// 正拿着锁的线程令牌（[`thread_token`]）；[`NO_HOLDER`] 表示没人拿。
    holder: AtomicUsize,
}

/// 线程令牌：只借线程局部变量的地址，线程存活期间每个线程各不相同。
fn thread_token() -> usize {
    thread_local! {
        static TOKEN: u8 = const { 0 };
    }
    TOKEN.with(|token| std::ptr::from_ref(token) as usize)
}

/// 拿锁失败的原因。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DbError {
    /// 本线程已经拿着这把锁，又来拿。只有发布构建会返回它，调试构建直接 panic。
    Reentrant,
}

impl std::fmt::Display for DbError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Reentrant => f.write_str("数据库操作内部冲突，请稍后重试。"),
        }
    }
}

impl std::error::Error for DbError {}

impl DbError {
    /// 不可重入时的出路：调试构建 panic（带出错的调用位置），发布构建返回错误。
    #[cfg(debug_assertions)]
    #[track_caller]
    fn reentrant<T>() -> Result<T, Self> {
        let site = std::panic::Location::caller();
        panic!(
            "数据库锁不可重入（{site}）：本线程已经拿着这把锁，再等下去只会把自己锁死；沿用手上的连接，不要再调会加锁的函数。"
        )
    }

    #[cfg(not(debug_assertions))]
    fn reentrant<T>() -> Result<T, Self> {
        Err(Self::Reentrant)
    }
}

/// 拿着锁期间可用的连接借用；离开作用域自动解锁。
pub struct DbGuard<'a> {
    inner: Option<MutexGuard<'a, Connection>>,
    holder: &'a AtomicUsize,
}

impl Deref for DbGuard<'_> {
    type Target = Connection;

    fn deref(&self) -> &Connection {
        self.inner
            .as_ref()
            .expect("guard alive while borrowed")
            .deref()
    }
}

impl DerefMut for DbGuard<'_> {
    fn deref_mut(&mut self) -> &mut Connection {
        self.inner
            .as_mut()
            .expect("guard alive while borrowed")
            .deref_mut()
    }
}

impl Drop for DbGuard<'_> {
    fn drop(&mut self) {
        // 先放锁、再清标记：保证「有标记 ⟹ 锁确实被它拿着」。
        drop(self.inner.take());
        self.holder.store(NO_HOLDER, Ordering::Release);
    }
}

impl Db {
    pub fn new(conn: Connection) -> Self {
        Self {
            inner: Mutex::new(conn),
            holder: AtomicUsize::new(NO_HOLDER),
        }
    }

    /// 加锁。调用方拿着返回的借用期间不得再调任何会加锁的函数（见类型说明）。
    ///
    /// 上一个拿着锁的线程 panic 了也不挡后来的人：连接本身没坏，锁在 unwind 时已经放开；
    /// 只是它没走完的事务还开着，这里退掉——别让半截写入留到下一次，也别一直占着写锁。
    /// （发布构建也是 unwind，M7 F1 起这条路径在正式版里走得到；以前它会让每一次数据库操作
    /// 都报「正忙」，直到重启应用。）
    #[track_caller]
    pub fn lock(&self) -> Result<DbGuard<'_>, DbError> {
        let me = thread_token();
        if self.holder.load(Ordering::Relaxed) == me {
            return DbError::reentrant();
        }
        let inner = self.inner.lock().unwrap_or_else(|poisoned| {
            let conn = poisoned.into_inner();
            if !conn.is_autocommit() {
                let _ = conn.execute_batch("ROLLBACK");
            }
            conn
        });
        self.holder.store(me, Ordering::Relaxed);
        Ok(DbGuard {
            inner: Some(inner),
            holder: &self.holder,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::sync::mpsc;
    use std::thread;
    use std::time::Duration;

    fn db() -> Db {
        Db::new(Connection::open_in_memory().expect("open"))
    }

    #[test]
    fn guard_borrows_the_connection_and_unlocks_on_drop() {
        let db = db();
        {
            let conn = db.lock().expect("lock");
            conn.execute_batch("CREATE TABLE t(x);").expect("ddl");
            conn.execute("INSERT INTO t VALUES (7)", [])
                .expect("insert");
        }
        // 前一个借用已经放锁：同一线程可以再拿。
        let conn = db.lock().expect("lock again");
        let count: i64 = conn
            .query_row("SELECT count(*) FROM t", [], |row| row.get(0))
            .expect("count");
        assert_eq!(count, 1);
    }

    #[test]
    fn separate_databases_are_not_reentrant() {
        // 各自有各的锁：同一个线程同时拿两把是正当的，不能误报。
        let first = db();
        let second = db();
        let _a = first.lock().expect("first");
        let _b = second.lock().expect("second");
    }

    #[test]
    fn another_thread_waits_for_the_lock_without_being_mistaken_for_a_reentry() {
        let db = Arc::new(db());
        let holder = db.lock().expect("lock");
        let (started_tx, started_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();
        let other = {
            let db = Arc::clone(&db);
            thread::spawn(move || {
                started_tx.send(()).expect("started");
                let conn = db.lock().expect("lock after waiting");
                conn.execute_batch("SELECT 1;").expect("query");
                done_tx.send(()).expect("done");
            })
        };
        started_rx.recv().expect("other thread started");
        // 另一个线程在等：既不该误判成重入，也不该越过还没放锁的这一方。
        assert!(done_rx.recv_timeout(Duration::from_millis(150)).is_err());
        drop(holder);
        done_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("acquired after drop");
        other.join().expect("other thread finished");
    }

    /// M7 F1 的后续：发布构建改成 unwind 之后，「拿着锁的时候 panic」不再直接带崩进程，
    /// 这条路径在正式版里走得到——不能让它把后面的每一次数据库操作都挡在门外。
    #[test]
    fn a_panic_while_holding_the_lock_does_not_lock_everyone_out() {
        let db = Arc::new(db());
        db.lock()
            .expect("lock")
            .execute_batch("CREATE TABLE t(x);")
            .expect("ddl");
        let panicked = {
            let db = Arc::clone(&db);
            thread::spawn(move || {
                let conn = db.lock().expect("lock");
                conn.execute_batch("BEGIN; INSERT INTO t VALUES (1);")
                    .expect("begin");
                panic!("boom in the middle of a transaction");
            })
        };
        assert!(panicked.join().is_err(), "那个线程应当 panic 过");

        // 下一个来拿锁的照常拿到；没走完的事务已经退掉，表里没有那一半。
        let conn = db.lock().expect("lock still works after a panic");
        assert!(conn.is_autocommit(), "被打断的事务应当已经退掉");
        let count: i64 = conn
            .query_row("SELECT count(*) FROM t", [], |row| row.get(0))
            .expect("count");
        assert_eq!(count, 0);
        // 连接还能照常读写。
        conn.execute("INSERT INTO t VALUES (2)", [])
            .expect("usable");
        let count: i64 = conn
            .query_row("SELECT count(*) FROM t", [], |row| row.get(0))
            .expect("count");
        assert_eq!(count, 1);
    }

    #[test]
    #[cfg(debug_assertions)]
    #[should_panic(expected = "数据库锁不可重入")]
    fn reentrant_lock_panics_in_debug_builds() {
        let db = db();
        let _held = db.lock().expect("lock");
        let _again = db.lock().expect("must not get here");
    }

    #[test]
    #[cfg(not(debug_assertions))]
    fn reentrant_lock_is_an_error_in_release_builds() {
        let db = db();
        let held = db.lock().expect("lock");
        match db.lock() {
            Err(error) => assert_eq!(error, DbError::Reentrant),
            Ok(_) => panic!("发布构建里重入也必须报错，不能悄悄放行"),
        }
        drop(held);
        assert!(db.lock().is_ok(), "放锁之后恢复正常");
    }
}
