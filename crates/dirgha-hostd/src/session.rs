//! The state a dial-out session keeps between attempts: a bounded reconnect policy, a bounded
//! outbox, the cancellation flag that a dead channel trips, and the freshness window an action
//! envelope has to fall inside.
//!
//! All of it is pure logic with no socket in it, so the bounds and the backoff curve are tested
//! directly instead of being inferred from a timing-dependent integration test.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

/// An action older than this is refused: a replayed envelope has an old `issued_at_unix`, and a
/// clock that is wildly ahead is not a clock this host will act on.
pub const MAX_ACTION_AGE_UNIX: u64 = 300;
/// How far ahead of the host's clock an envelope may claim to be issued.
pub const MAX_ACTION_SKEW_UNIX: u64 = 60;

/// How hard to try to get the channel back, and how much unfinished work may wait for it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReconnectPolicy {
    /// Attempts *after* the first one. Zero means one connection and then exit, as before.
    pub max_attempts: u32,
    pub initial_backoff_ms: u64,
    pub max_backoff_ms: u64,
    /// How many observations may wait for a live channel, and how many inbound actions may wait
    /// behind the one being executed. One number for both, because both are "work the far end
    /// asked for, waiting for this host to catch up".
    pub queue_capacity: usize,
}

impl Default for ReconnectPolicy {
    fn default() -> Self {
        Self { max_attempts: 4, initial_backoff_ms: 200, max_backoff_ms: 2_000, queue_capacity: 32 }
    }
}

impl ReconnectPolicy {
    /// One connection, no retries. The behaviour this transport had before reconnection existed.
    pub fn none() -> Self {
        Self { max_attempts: 0, ..Self::default() }
    }

    pub fn allows_reconnect(&self) -> bool {
        self.max_attempts > 0
    }

    /// Exponential backoff, capped. `attempt` is 1 for the first retry.
    pub fn backoff(&self, attempt: u32) -> Duration {
        let shift = attempt.saturating_sub(1).min(16);
        let scaled = self.initial_backoff_ms.saturating_mul(1u64 << shift);
        Duration::from_millis(scaled.min(self.max_backoff_ms))
    }
}

/// A refusals-only FIFO: it never silently discards. A full queue refuses the new item and counts
/// the refusal, so an operator can see that something was dropped and why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QueueError {
    Full { capacity: usize },
}

impl std::fmt::Display for QueueError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Full { capacity } => write!(formatter, "QUEUE_FULL: the {capacity}-entry queue is full"),
        }
    }
}

#[derive(Debug, Clone)]
pub struct OutboundQueue<T> {
    capacity: usize,
    items: VecDeque<T>,
    refused: u64,
}

impl<T> OutboundQueue<T> {
    pub fn new(capacity: usize) -> Self {
        Self { capacity: capacity.max(1), items: VecDeque::new(), refused: 0 }
    }

    pub fn capacity(&self) -> usize {
        self.capacity
    }

    pub fn len(&self) -> usize {
        self.items.len()
    }

    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    /// How many items were refused because the queue was full. Monotonic for the life of the run.
    pub fn refused(&self) -> u64 {
        self.refused
    }

    pub fn push(&mut self, item: T) -> Result<(), QueueError> {
        if self.items.len() >= self.capacity {
            self.refused += 1;
            return Err(QueueError::Full { capacity: self.capacity });
        }
        self.items.push_back(item);
        Ok(())
    }

    pub fn pop(&mut self) -> Option<T> {
        self.items.pop_front()
    }

    /// Drain in arrival order, for a fresh session.
    pub fn drain(&mut self) -> Vec<T> {
        self.items.drain(..).collect()
    }

    pub fn clear(&mut self) {
        self.items.clear();
    }
}

/// The flag a dead channel sets. `execute_command` polls it, so a command that is still running
/// when the peer disappears is killed instead of being left to finish into a socket nobody holds.
#[derive(Debug, Clone, Default)]
pub struct CancelFlag(Arc<AtomicBool>);

impl CancelFlag {
    pub fn new() -> Self {
        Self(Arc::new(AtomicBool::new(false)))
    }

    pub fn cancel(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

/// Why an envelope is not fresh enough to run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Freshness {
    Fresh,
    Stale { age: u64 },
    Future { ahead: u64 },
}

impl Freshness {
    pub fn is_fresh(self) -> bool {
        matches!(self, Self::Fresh)
    }
}

/// The replay window an envelope's `issued_at_unix` has to fall inside.
pub fn freshness(issued_at_unix: u64, now_unix: u64) -> Freshness {
    if issued_at_unix > now_unix.saturating_add(MAX_ACTION_SKEW_UNIX) {
        return Freshness::Future { ahead: issued_at_unix - now_unix };
    }
    let age = now_unix.saturating_sub(issued_at_unix);
    if age > MAX_ACTION_AGE_UNIX {
        return Freshness::Stale { age };
    }
    Freshness::Fresh
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_grows_then_stops_at_the_cap() {
        let policy = ReconnectPolicy { max_attempts: 6, initial_backoff_ms: 100, max_backoff_ms: 500, queue_capacity: 4 };
        assert_eq!(policy.backoff(1), Duration::from_millis(100));
        assert_eq!(policy.backoff(2), Duration::from_millis(200));
        assert_eq!(policy.backoff(3), Duration::from_millis(400));
        assert_eq!(policy.backoff(4), Duration::from_millis(500));
        assert_eq!(policy.backoff(99), Duration::from_millis(500));
        assert_eq!(ReconnectPolicy::none().backoff(1), Duration::from_millis(200));
        assert!(!ReconnectPolicy::none().allows_reconnect());
    }

    #[test]
    fn a_full_queue_refuses_the_new_item_and_counts_it() {
        let mut queue = OutboundQueue::new(2);
        assert_eq!(queue.capacity(), 2);
        queue.push("one").unwrap();
        queue.push("two").unwrap();
        let error = queue.push("three").unwrap_err();
        assert_eq!(error, QueueError::Full { capacity: 2 });
        assert_eq!(queue.len(), 2, "a refusal must not evict work that is already queued");
        assert_eq!(queue.refused(), 1);
        assert_eq!(queue.drain(), vec!["one", "two"]);
        assert!(queue.is_empty());
        assert!(queue.pop().is_none());

        // Capacity zero is clamped to one: a queue that can hold nothing is a deadlock, not a bound.
        let mut tiny = OutboundQueue::new(0);
        assert_eq!(tiny.capacity(), 1);
        tiny.push(1).unwrap();
        assert!(tiny.push(2).is_err());
    }

    #[test]
    fn a_cancel_flag_is_shared_between_a_channel_and_a_running_command() {
        let flag = CancelFlag::new();
        let watcher = flag.clone();
        assert!(!watcher.is_cancelled());
        flag.cancel();
        assert!(watcher.is_cancelled());
    }

    #[test]
    fn freshness_refuses_stale_and_future_envelopes() {
        let now = 1_700_000_000;
        assert!(freshness(now, now).is_fresh());
        assert!(freshness(now - MAX_ACTION_AGE_UNIX, now).is_fresh());
        assert_eq!(freshness(now - MAX_ACTION_AGE_UNIX - 1, now), Freshness::Stale { age: MAX_ACTION_AGE_UNIX + 1 });
        assert!(freshness(now + MAX_ACTION_SKEW_UNIX, now).is_fresh());
        assert_eq!(
            freshness(now + MAX_ACTION_SKEW_UNIX + 1, now),
            Freshness::Future { ahead: MAX_ACTION_SKEW_UNIX + 1 }
        );
    }
}
