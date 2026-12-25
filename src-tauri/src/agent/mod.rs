//! Agent 后端（设计 4）：统一事件流、pi 默认后端、直连兜底与降级。
//!
//! - [`backend`]：`AgentEvent` 与后端契约。
//! - [`normalize`]：B2 的事件归一化（契约测试用 P2A 的实测时间线）。

pub mod backend;
pub mod normalize;
