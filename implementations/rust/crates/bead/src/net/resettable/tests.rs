use std::io::ErrorKind;

use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::{TcpListener, TcpStream};

use super::Resettable;

/// A connection over the loopback: its client's end, and its server's.
async fn connected() -> (Resettable<TcpStream>, TcpStream) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (client, accepted) = tokio::join!(
        TcpStream::connect(listener.local_addr().unwrap()),
        listener.accept()
    );

    (Resettable::new(client.unwrap()), accepted.unwrap().0)
}

#[tokio::test]
async fn ends_its_peer_as_it_drops_and_resets_it_once_readied_its_halves_held_apart() {
    let (mut client, mut server) = connected().await;
    let resetter = client.resetter();

    client.write_all(&[7]).await.unwrap();
    drop(client);
    assert_eq!(server.read(&mut [0; 8]).await.unwrap(), 1);
    assert_eq!(server.read(&mut [0; 8]).await.unwrap(), 0, "its end");
    resetter.ready();

    let (client, mut server) = connected().await;
    let resetter = client.resetter();
    let (reading, writing) = tokio::io::split(client);

    resetter.ready();
    drop(reading);
    drop(writing);

    let error = server.read(&mut [0; 8]).await.unwrap_err();

    assert_eq!(error.kind(), ErrorKind::ConnectionReset);
}
