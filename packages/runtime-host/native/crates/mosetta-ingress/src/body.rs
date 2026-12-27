use bytes::Bytes;
use http_body::{Body, Frame, SizeHint};
use hyper::body::Incoming;
use mosetta_host_api::BodyStream;
use mosetta_storage::StreamingObject;
use std::pin::Pin;
use std::task::{Context, Poll};
use tokio::io::AsyncRead;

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
                buf: vec![0u8; 64 * 1024],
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
            Self::Full(opt) => match opt.take() {
                Some(b) if !b.is_empty() => Poll::Ready(Some(Ok(Frame::data(b)))),
                _ => Poll::Ready(None),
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
                buf,
                done,
                ..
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
                            Poll::Ready(None)
                        } else {
                            let bytes = Bytes::copy_from_slice(&buf[..n]);
                            Poll::Ready(Some(Ok(Frame::data(bytes))))
                        }
                    }
                    Poll::Ready(Err(e)) => {
                        *done = true;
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
        }
    }

    fn is_end_stream(&self) -> bool {
        match self {
            Self::Empty => true,
            Self::Full(opt) => opt.is_none(),
            Self::EngineStream { done, .. }
            | Self::StorageStream { done, .. }
            | Self::ProxyStream { done, .. } => *done,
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
        }
    }
}
