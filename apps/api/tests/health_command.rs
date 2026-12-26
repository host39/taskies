use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::process::Command;
use std::thread;

#[test]
fn health_reports_the_running_servers_readiness() {
    for (status, expected) in [
        ("200 OK", 0),
        ("503 Service Unavailable", 1),
        ("302 Found", 1),
    ] {
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut child = Command::new(env!("CARGO_BIN_EXE_server"))
            .arg("health")
            .env_clear()
            .env("HOST", "0.0.0.0")
            .env("PORT", server.local_addr().unwrap().port().to_string())
            .spawn()
            .unwrap();
        let listener = thread::spawn(move || {
            let (mut stream, _) = server.accept().unwrap();
            let mut headers = BufReader::new(&stream).lines();
            assert_eq!(
                headers.next().unwrap().unwrap(),
                "GET /health/ready HTTP/1.1"
            );
            for line in headers {
                if line.unwrap().is_empty() {
                    break;
                }
            }
            write!(stream, "HTTP/1.1 {status}\r\nContent-Length: 0\r\n\r\n").unwrap();
        });
        assert_eq!(child.wait().unwrap().code(), Some(expected));
        listener.join().unwrap();
    }
}
