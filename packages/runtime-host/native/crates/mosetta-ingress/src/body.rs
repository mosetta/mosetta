use crate::slow_client::{MAX_FULL_FRAME_BYTES, ResponseWatchdog, SlowClientLimiter};
use bytes::Bytes;
use http_body::{Body, Frame, SizeHint};
use hyper::body::Incoming;
use mosetta_host_api::BodyStream;
use mosetta_storage::StreamingObject;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::io::AsyncRead;
use tokio_util::sync::CancellationToken;

/// Bounded-buffer response body wrapper enforcing consumer write-idle timeouts
/// and deterministic RAII guard release on completion, error, or cancellation.
pub struct GuardedIngressBody {
    inner: IngressBody,
    watchdog: Option<ResponseWatchdog>,
    guards: Vec<Box<dyn Send + Sync>>,
}

impl GuardedIngressBody {
    fn release(&mut self) {
        if let Some(wd) = self.watchdog.take() {
            wd.close();
        }
        self.inner = IngressBody::Empty;
        self.guards.clear();
    }
}

impl Drop for GuardedIngressBody {
    fn drop(&mut self) {
        self.release();
    }
}

/// Zero-buffer HTTP response body supporting empty, static bytes, streaming V8/SSE streams
/// (with immediate cancellation on client disconnect), streaming disk objects from
/// `mosetta-storage`, and zero-buffer HTTP/2 cluster proxy streams (propagating `RST_STREAM`
/// cancellation upstream when dropped).
pub enum IngressBody {
    Empty,
    Full(Option<Bytes>),
    EngineStream {
        stream: BodyStream,
        done: bool,
    },
    StorageStream {
        reader: tokio::io::Take<tokio::fs::File>,
        content_length: u64,
        buf: Vec<u8>,
        done: bool,
    },
    ProxyStream {
        incoming: Incoming,
        done: bool,
        /// Optional RAII guard (e.g. predicted-inflight / latency tracker) held until stream ends or cancels.
        _guard: Option<Box<dyn Send + Sync>>,
    },
    #[doc(hidden)]
    Guarded(Box<GuardedIngressBody>),
}

impl IngressBody {
    pub fn empty() -> Self {
        Self::Empty
    }

    pub fn from_bytes(bytes: impl Into<Bytes>) -> Self {
        let b = bytes.into();
        if b.is_empty() {
            Self::Empty
        } else {
            Self::Full(Some(b))
        }
    }

    pub fn from_engine_stream(stream: BodyStream) -> Self {
        Self::EngineStream {
            stream,
            done: false,
        }
    }

    pub fn from_storage_stream(stream: Box<StreamingObject>) -> Self {
        let content_length = stream.content_length;
        match stream.into_reader() {
            Some(reader) => Self::StorageStream {
                reader,
                content_length,
                buf: vec![0u8; 32 * 1024],
                done: false,
            },
            None => Self::Empty,
        }
    }

    pub fn from_proxy_stream(
        incoming: Incoming,
        guard: Option<Box<dyn Send + Sync>>,
    ) -> Self {
        Self::ProxyStream {
            incoming,
            done: false,
            _guard: guard,
        }
    }

    /// Returns `true` if this body is a live stream (`EngineStream`, `StorageStream`, `ProxyStream`).
    pub(crate) fn is_streaming(&self) -> bool {
        match self {
            Self::EngineStream { done, .. }
            | Self::StorageStream { done, .. }
            | Self::ProxyStream { done, .. } => !*done,
            Self::Guarded(g) => g.inner.is_streaming(),
            Self::Empty | Self::Full(_) => false,
        }
    }

    /// Returns `Some(arm_immediately)` if this body needs a response write-idle watchdog.
    /// - `Some(true)` for already-ready multi-chunk `Full` (>16 KiB) and `StorageStream`.
    /// - `Some(false)` for `EngineStream` / `ProxyStream` (disarmed while waiting on SSE producer).
    /// - `None` for `Empty` or small single-frame `Full` (<=16 KiB).
    pub(crate) fn watchdog_mode(&self) -> Option<bool> {
        match self {
            Self::Empty => None,
            Self::Full(Some(b)) if b.len() > MAX_FULL_FRAME_BYTES => Some(true),
            Self::Full(_) => None,
            Self::StorageStream { done, .. } if !*done => Some(true),
            Self::StorageStream { .. } => None,
            Self::EngineStream { done, .. } | Self::ProxyStream { done, .. } if !*done => {
                Some(false)
            }
            Self::EngineStream { .. } | Self::ProxyStream { .. } => None,
            Self::Guarded(g) => g.inner.watchdog_mode(),
        }
    }

    /// Attach an RAII guard (e.g. `LocalRequestGuard` or `ResponseStreamGuard`) released
    /// as soon as this body finishes, errors, or is dropped.
    pub(crate) fn with_guard(self, guard: Box<dyn Send + Sync>) -> Self {
        match self {
            Self::Guarded(mut g) => {
                g.guards.push(guard);
                Self::Guarded(g)
            }
            other => Self::Guarded(Box::new(GuardedIngressBody {
                inner: other,
                watchdog: None,
                guards: vec![guard],
            })),
        }
    }

    /// Attach a response write-idle watchdog and optional RAII guard for public client delivery.
    pub(crate) fn with_delivery_protection(
        self,
        write_idle_timeout: Duration,
        limiter: Arc<SlowClientLimiter>,
        abort_token: Option<CancellationToken>,
        extra_guard: Option<Box<dyn Send + Sync>>,
    ) -> Self {
        let watchdog = self
            .watchdog_mode()
            .and_then(|arm_immediately| {
                ResponseWatchdog::spawn(write_idle_timeout, limiter, abort_token, arm_immediately)
            });

        if watchdog.is_none() && extra_guard.is_none() {
            return self;
        }

        match self {
            Self::Guarded(mut g) => {
                if let Some(wd) = watchdog {
                    g.watchdog = Some(wd);
                }
                if let Some(eg) = extra_guard {
                    g.guards.push(eg);
                }
                Self::Guarded(g)
            }
            other => {
                let mut guards = Vec::new();
                if let Some(eg) = extra_guard {
                    guards.push(eg);
                }
                Self::Guarded(Box::new(GuardedIngressBody {
                    inner: other,
                    watchdog,
                    guards,
                }))
            }
        }
    }

    /// Explicitly abort an unserved streaming body so its producer / grant cancels immediately.
    pub(crate) fn cancel_now(self) {
        drop(self);
    }
}

impl Body for IngressBody {
    type Data = Bytes;
    type Error = std::io::Error;

    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        match self.get_mut() {
            Self::Empty => Poll::Ready(None),
            Self::Full(opt) => match opt {
                Some(b) if b.is_empty() => {
                    *opt = None;
                    Poll::Ready(None)
                }
                Some(b) if b.len() <= MAX_FULL_FRAME_BYTES => {
                    let out = opt.take().unwrap();
                    Poll::Ready(Some(Ok(Frame::data(out))))
                }
                Some(b) => {
                    let chunk = b.split_to(MAX_FULL_FRAME_BYTES);
                    Poll::Ready(Some(Ok(Frame::data(chunk))))
                }
                None => Poll::Ready(None),
            },
            Self::EngineStream { stream, done } => {
                if *done {
                    return Poll::Ready(None);
                }
                let fut = stream.next_chunk();
                tokio::pin!(fut);
                match fut.poll(cx) {
                    Poll::Pending => Poll::Pending,
                    Poll::Ready(Some(Ok(chunk))) => {
                        Poll::Ready(Some(Ok(Frame::data(Bytes::from(chunk)))))
                    }
                    Poll::Ready(Some(Err(e))) => {
                        *done = true;
                        Poll::Ready(Some(Err(std::io::Error::other(e.to_string()))))
                    }
                    Poll::Ready(None) => {
                        *done = true;
                        Poll::Ready(None)
                    }
                }
            }
            Self::StorageStream {
                reader,
                content_length,
                buf,
                done,
            } => {
                if *done {
                    return Poll::Ready(None);
                }
                let mut read_buf = tokio::io::ReadBuf::new(buf);
                match Pin::new(reader).poll_read(cx, &mut read_buf) {
                    Poll::Pending => Poll::Pending,
                    Poll::Ready(Ok(())) => {
                        let n = read_buf.filled().len();
                        if n == 0 {
                            *done = true;
                            *content_length = 0;
                            *buf = Vec::new();
                            Poll::Ready(None)
                        } else {
                            *content_length = content_length.saturating_sub(n as u64);
                            let bytes = Bytes::copy_from_slice(&buf[..n]);
                            Poll::Ready(Some(Ok(Frame::data(bytes))))
                        }
                    }
                    Poll::Ready(Err(e)) => {
                        *done = true;
                        *content_length = 0;
                        *buf = Vec::new();
                        Poll::Ready(Some(Err(e)))
                    }
                }
            }
            Self::ProxyStream {
                incoming,
                done,
                _guard,
            } => {
                if *done {
                    return Poll::Ready(None);
                }
                match Pin::new(incoming).poll_frame(cx) {
                    Poll::Pending => Poll::Pending,
                    Poll::Ready(Some(Ok(frame))) => Poll::Ready(Some(Ok(frame))),
                    Poll::Ready(Some(Err(e))) => {
                        *done = true;
                        *_guard = None;
                        Poll::Ready(Some(Err(std::io::Error::other(e.to_string()))))
                    }
                    Poll::Ready(None) => {
                        *done = true;
                        *_guard = None;
                        Poll::Ready(None)
                    }
                }
            }
            Self::Guarded(g) => {
                if g.watchdog
                    .as_ref()
                    .is_some_and(ResponseWatchdog::is_timed_out)
                {
                    g.release();
                    return Poll::Ready(Some(Err(std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        "client response read idle timeout",
                    ))));
                }
                if let Some(ref wd) = g.watchdog {
                    wd.disarm();
                }
                match Pin::new(&mut g.inner).poll_frame(cx) {
                    Poll::Pending => Poll::Pending,
                    Poll::Ready(Some(Ok(frame))) => {
                        if g.inner.is_end_stream() {
                            g.release();
                        } else if let Some(ref wd) = g.watchdog {
                            wd.arm();
                        }
                        Poll::Ready(Some(Ok(frame)))
                    }
                    Poll::Ready(Some(Err(e))) => {
                        g.release();
                        Poll::Ready(Some(Err(e)))
                    }
                    Poll::Ready(None) => {
                        g.release();
                        Poll::Ready(None)
                    }
                }
            }
        }
    }

    fn is_end_stream(&self) -> bool {
        match self {
            Self::Empty => true,
            Self::Full(opt) => opt.is_none(),
            Self::EngineStream { done, .. }
            | Self::StorageStream { done, .. }
            | Self::ProxyStream { done, .. } => *done,
            Self::Guarded(g) => g.inner.is_end_stream(),
        }
    }

    fn size_hint(&self) -> SizeHint {
        match self {
            Self::Empty => SizeHint::with_exact(0),
            Self::Full(Some(b)) => SizeHint::with_exact(b.len() as u64),
            Self::Full(None) => SizeHint::with_exact(0),
            Self::EngineStream { .. } => SizeHint::default(),
            Self::StorageStream { content_length, .. } => SizeHint::with_exact(*content_length),
            Self::ProxyStream { incoming, .. } => incoming.size_hint(),
            Self::Guarded(g) => g.inner.size_hint(),
        }
    }
}
