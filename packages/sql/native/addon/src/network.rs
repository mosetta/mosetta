use anyhow::{ensure, Result};
use libsql_server::{
    config::{AdminApiConfig, RpcClientConfig, RpcServerConfig, TlsConfig},
    net::AddrIncoming,
    Server,
};
use serde::Deserialize;
use std::{net::Ipv6Addr, path::PathBuf};
use tokio::net::TcpListener;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Identity {
    ca: PathBuf,
    cert: PathBuf,
    key: PathBuf,
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Network {
    host: Option<String>,
    port: u16,
    tls: Option<Identity>,
    http_port: u16,
    admin_port: u16,
    max_active_namespaces: Option<usize>,
}

impl Network {
    pub(super) async fn configure(
        self,
        server: &mut Server,
        primary: u16,
        listen: bool,
    ) -> Result<u16> {
        let host = self.host.as_deref().unwrap_or("127.0.0.1");
        let ipv6 = host.parse::<Ipv6Addr>().is_ok();
        ensure!(
            !host.is_empty()
                && (ipv6
                    || host
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b'_'))),
            "Invalid replication address"
        );
        ensure!(
            listen || self.port == 0,
            "Only a primary can bind a replication port"
        );
        ensure!(
            primary == 0 || (self.admin_port == 0 && self.http_port == 0),
            "No HTTP listeners on replicas"
        );
        if let Some(max) = self.max_active_namespaces {
            ensure!(max > 0, "Invalid namespace limit");
            server.max_active_namespaces = max;
        }
        let tls_config = if let Some(tls) = self.tls {
            ensure!(
                listen || primary != 0,
                "TLS requires a replication endpoint"
            );
            ensure!(
                [&tls.key, &tls.cert, &tls.ca]
                    .iter()
                    .all(|path| path.is_absolute() && path.is_file()),
                "Missing TLS material"
            );
            Some(TlsConfig {
                ca_cert: tls.ca,
                cert: tls.cert,
                key: tls.key,
            })
        } else {
            ensure!(
                host == "127.0.0.1",
                "Replication outside loopback requires mutual TLS"
            );
            None
        };
        if primary != 0 {
            let scheme = if tls_config.is_some() {
                "https"
            } else {
                "http"
            };
            let authority = if ipv6 {
                format!("[{host}]")
            } else {
                host.to_string()
            };
            let mut connector = hyper::client::HttpConnector::new();
            connector.enforce_http(false);
            connector.set_nodelay(true);
            server.rpc_client_config = Some(RpcClientConfig {
                remote_url: format!("{scheme}://{authority}:{primary}"),
                connector,
                tls_config,
            });
            return Ok(0);
        }
        if self.http_port != 0 {
            server.user_api_config.http_acceptor = Some(loopback(self.http_port).await?);
        }
        if self.admin_port != 0 {
            server.admin_api_config = Some(AdminApiConfig {
                acceptor: loopback(self.admin_port).await?,
                connector: hyper_rustls::HttpsConnectorBuilder::new()
                    .with_native_roots()
                    .https_or_http()
                    .enable_http1()
                    .build(),
                disable_metrics: true,
                auth_key: None,
            });
        }
        if !listen {
            return Ok(0);
        }
        let socket = TcpListener::bind((host, self.port)).await?;
        let port = socket.local_addr()?.port();
        server.rpc_server_config = Some(RpcServerConfig {
            acceptor: AddrIncoming::new(socket),
            tls_config,
        });
        Ok(port)
    }
}
async fn loopback(port: u16) -> Result<AddrIncoming> {
    Ok(AddrIncoming::new(
        TcpListener::bind(("127.0.0.1", port)).await?,
    ))
}
