// One server per loaded add-on. Never pass a Node handle to a Tokio task.
mod query;

use libsql_server::{
    config::{RpcClientConfig, RpcServerConfig},
    net::AddrIncoming,
    LocalSession, LocalSql, Server,
};
use std::{
    ffi::c_void,
    fs::{self, File},
    os::fd::AsRawFd,
    panic::{catch_unwind, AssertUnwindSafe},
    path::PathBuf,
    sync::{mpsc, Arc, Mutex},
    thread,
    time::Duration,
};
use tokio::{net::TcpListener, runtime::Handle, sync::Notify};

type NapiPtr = *mut c_void;
type Slot = Arc<tokio::sync::Mutex<Option<(String, LocalSession)>>>;
type Started = (u16, Arc<Notify>, Handle, LocalSql);

struct Running {
    // Identifies the owning napi_env, never dereferenced.
    owner: usize,
    directory: File,
    slots: [Slot; 8],
    jobs: Arc<()>,
    handle: Handle,
    sql: LocalSql,
    signal: Arc<Notify>,
    thread: thread::JoinHandle<anyhow::Result<()>>,
}

enum Instance {
    Idle,
    Online(Box<Running>),
    Quarantined,
}
static RUN: Mutex<Instance> = Mutex::new(Instance::Idle);

fn guarded<T>(fallback: T, f: impl FnOnce() -> T) -> T {
    catch_unwind(AssertUnwindSafe(f)).unwrap_or(fallback)
}

struct Options {
    directory: PathBuf,
    primary: u16,
    listen: bool,
    shutdown_ms: u32,
}

async fn serve(config: Options, tx: mpsc::Sender<Started>) -> anyhow::Result<()> {
    let mut server: Server = Server::default();
    server.path = config.directory.into();
    server.disable_namespaces = false;
    server.db_config.snapshot_at_shutdown = true;
    server.shutdown_timeout = Duration::from_millis(config.shutdown_ms.into());
    let mut port = 0;
    if config.primary != 0 {
        let mut connector = hyper::client::HttpConnector::new();
        connector.set_nodelay(true);
        server.rpc_client_config = Some(RpcClientConfig {
            remote_url: format!("http://127.0.0.1:{}", config.primary),
            connector,
            tls_config: None,
        });
    } else if config.listen {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        port = listener.local_addr()?.port();
        server.rpc_server_config = Some(RpcServerConfig {
            acceptor: AddrIncoming::new(listener),
            tls_config: None,
        });
    }

    let signal = server.shutdown.clone();
    let (ready, rx) = tokio::sync::oneshot::channel();
    let run = server.start_local(ready);
    tokio::pin!(run);
    tokio::select! {
        result = &mut run => return result,
        sql = rx => tx.send((port, signal, Handle::current(), sql?)).map_err(|_| anyhow::anyhow!("host closed"))?,
    }
    run.await
}

fn start(owner: usize, config: Options) -> i32 {
    let mut state = RUN.lock().unwrap();
    if !matches!(*state, Instance::Idle) {
        return -2;
    }
    if !config.directory.is_absolute() || (config.primary != 0 && config.listen) {
        return -1;
    }
    if fs::create_dir_all(&config.directory).is_err() {
        return -1;
    }
    // Lock the directory inode itself. No lockfile can be unlinked and replaced.
    let Ok(directory) = File::open(&config.directory) else {
        return -1;
    };
    if unsafe { libc::flock(directory.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return -3;
    }
    let (tx, rx) = mpsc::channel();
    let Ok(thread) = thread::Builder::new()
        .name("mosetta-sql".into())
        .spawn(move || {
            let rt = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()?;
            let result = rt.block_on(serve(config, tx));
            rt.shutdown_timeout(Duration::from_secs(3));
            result
        })
    else {
        return -1;
    };
    let Ok((port, signal, handle, sql)) = rx.recv() else {
        if thread.join().is_err() {
            *state = Instance::Quarantined;
        }
        return -1;
    };
    *state = Instance::Online(Box::new(Running {
        owner,
        directory,
        slots: std::array::from_fn(|_| Slot::default()),
        jobs: Arc::new(()),
        handle,
        sql,
        signal,
        thread,
    }));
    i32::from(port)
}

#[no_mangle]
pub unsafe extern "C" fn sql_start(
    env: NapiPtr,
    path: *const u8,
    len: usize,
    primary: u16,
    listen: bool,
    shutdown_ms: u32,
) -> i32 {
    guarded(-1, || {
        let Ok(path) = std::str::from_utf8(std::slice::from_raw_parts(path, len)) else {
            return -1;
        };
        start(
            env as usize,
            Options {
                directory: path.into(),
                primary,
                listen,
                shutdown_ms,
            },
        )
    })
}

#[no_mangle]
pub extern "C" fn sql_release(env: NapiPtr, lane: u32) -> bool {
    guarded(false, || {
        let state = RUN.lock().unwrap();
        let Instance::Online(run) = &*state else {
            return false;
        };
        let Some(slot) = run.slots.get(lane as usize) else {
            return false;
        };
        if run.owner != env as usize || Arc::strong_count(slot) != 1 {
            return false;
        }
        let _entered = run.handle.enter();
        drop(slot.blocking_lock().take());
        true
    })
}

#[no_mangle]
pub extern "C" fn sql_stop(env: NapiPtr) -> i32 {
    guarded(-1, || {
        let mut state = RUN.lock().unwrap();
        let Instance::Online(run) = &*state else {
            return -2;
        };
        if run.owner != env as usize {
            return -2;
        }
        if Arc::strong_count(&run.jobs) != 1 {
            return -3;
        }
        let Instance::Online(run) = std::mem::replace(&mut *state, Instance::Quarantined) else {
            return -2;
        };
        let running = !run.thread.is_finished();
        {
            let _entered = run.handle.enter();
            drop(run.slots);
        }
        run.signal.notify_one();
        // Keep the Hrana upgrade sender and directory lock until the shutdown future completes.
        let joined = run.thread.join();
        drop(run.sql);
        if running && matches!(joined, Ok(Ok(()))) {
            drop(run.directory);
            *state = Instance::Idle;
            0
        } else {
            // An unclean shutdown can leave native work in flight. Keep the lock until process exit.
            std::mem::forget(run.directory);
            -1
        }
    })
}

extern "C" {
    fn sql_init(env: NapiPtr, exports: NapiPtr) -> NapiPtr;
}

#[no_mangle]
pub unsafe extern "C" fn napi_register_module_v1(env: NapiPtr, exports: NapiPtr) -> NapiPtr {
    sql_init(env, exports)
}
