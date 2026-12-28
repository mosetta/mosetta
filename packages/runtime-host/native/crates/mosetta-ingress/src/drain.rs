//! One deadline for all open sockets and HTTP/2 stream tasks during shutdown.
//! Hyper spawns HTTP/2 streams independently of the connection driver. Track
//! both, or a handler can still be using SQL when its listener has exited.
use std::future::Future;
use std::time::Duration;
use tokio::task::JoinHandle;
use tokio::time::{Instant, timeout_at};
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;

pub(crate) const DEFAULT_DRAIN: Duration = Duration::from_secs(5);

#[derive(Clone, Default)]
pub(crate) struct ConnectionTasks {
    tracker: TaskTracker,
    force: CancellationToken,
}

impl ConnectionTasks {
    pub(crate) fn spawn(&self, task: impl Future + Send + 'static) {
        let force = self.force.clone();
        self.tracker.spawn(async move {
            tokio::select! {
                biased;
                _ = force.cancelled() => {}
                _ = task => {}
            }
        });
    }

    /// Call after the accept loop has stopped creating connections. On expiry
    /// drop all remaining bodies (including proxied responses and SSE), then
    /// join the cancellation cleanups before the runtime closes its stores.
    pub(crate) async fn drain_until(self, deadline: Instant) -> bool {
        self.tracker.close();
        if timeout_at(deadline, self.tracker.wait()).await.is_ok() {
            return true;
        }
        tracing::warn!(
            remaining = self.tracker.len(),
            "ingress drain deadline reached"
        );
        self.force.cancel();
        self.tracker.wait().await;
        false
    }
}

impl<F: Future + Send + 'static> hyper::rt::Executor<F> for ConnectionTasks {
    fn execute(&self, task: F) {
        self.spawn(task);
    }
}

pub(crate) async fn stop_background(mut task: JoinHandle<()>, deadline: Instant) -> bool {
    match timeout_at(deadline, &mut task).await {
        Ok(result) => result.is_ok(),
        Err(_) => {
            task.abort();
            let _ = task.await;
            false
        }
    }
}
