use std::{
    fmt,
    io::{Read, Write},
    net::{Ipv4Addr, TcpListener, TcpStream},
    path::Path,
    thread,
    time::{Duration, Instant},
};

use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use reqwest::{Url, blocking::Client};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

const TIMEOUT: Duration = Duration::from_secs(120);
const BUNDLED_CONFIG: Option<&str> = option_env!("HIRZ_WINDOWS_GOOGLE_CLIENT_JSON");

#[derive(Debug)]
pub enum GoogleError {
    MissingConfig,
    InvalidConfig,
    Browser,
    Canceled,
    Timeout,
    Failed,
}

impl fmt::Display for GoogleError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::MissingConfig => {
                "This HirzPass build needs a Google OAuth Desktop client configuration."
            }
            Self::InvalidConfig => "Choose a valid Google OAuth Desktop app client JSON file.",
            Self::Browser => "Could not open the system browser.",
            Self::Canceled => "Google sign-in was canceled.",
            Self::Timeout => "Google sign-in timed out.",
            Self::Failed => "Google sign-in could not finish.",
        })
    }
}

impl std::error::Error for GoogleError {}

#[derive(Deserialize)]
struct DesktopClientFile {
    installed: DesktopClient,
}

#[derive(Deserialize)]
struct DesktopClient {
    client_id: String,
    client_secret: Zeroizing<String>,
}

pub fn uses_bundled_configuration() -> bool {
    BUNDLED_CONFIG.is_some_and(|value| !value.trim().is_empty())
}

fn configuration(local_file: Option<&Path>) -> Result<DesktopClient, GoogleError> {
    let raw = if let Some(config) = BUNDLED_CONFIG.filter(|value| !value.trim().is_empty()) {
        Zeroizing::new(config.as_bytes().to_vec())
    } else if let Some(path) = local_file.filter(|path| !path.as_os_str().is_empty()) {
        Zeroizing::new(std::fs::read(path).map_err(|_| GoogleError::InvalidConfig)?)
    } else if cfg!(debug_assertions) {
        let value =
            Zeroizing::new(std::env::var("HIRZ_WINDOWS_GOOGLE_CLIENT_JSON").unwrap_or_default());
        if value.trim().is_empty() {
            return Err(GoogleError::MissingConfig);
        }
        Zeroizing::new(value.as_bytes().to_vec())
    } else {
        return Err(GoogleError::MissingConfig);
    };
    parse_configuration(&raw)
}

fn parse_configuration(raw: &[u8]) -> Result<DesktopClient, GoogleError> {
    let file: DesktopClientFile =
        serde_json::from_slice(raw).map_err(|_| GoogleError::InvalidConfig)?;
    let settings = file.installed;
    let suffix = ".apps.googleusercontent.com";
    if settings.client_secret.trim().is_empty()
        || !settings.client_id.strip_suffix(suffix).is_some_and(|id| {
            !id.is_empty()
                && id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
    {
        return Err(GoogleError::InvalidConfig);
    }
    Ok(settings)
}

/// How the app shows Google's page. It gets only the exact address that `sign_in` made.
pub trait Browser {
    fn open(&mut self, address: &Url) -> Result<(), GoogleError>;
    /// Asked again and again while the user is in the browser. True ends this sign-in.
    fn canceled(&mut self) -> bool {
        false
    }
    fn arabic(&self) -> bool {
        false
    }
}

/// The browser page that waits for the result. It says that the sign-in worked only after `finish(true)`.
pub struct Page {
    stream: Option<TcpStream>,
    arabic: bool,
}

impl Page {
    pub fn finish(mut self, signed_in: bool) {
        self.answer(if signed_in { Outcome::SignedIn } else { Outcome::Failed });
    }

    fn answer(&mut self, outcome: Outcome) {
        if let Some(stream) = self.stream.take() {
            let _ = respond(stream, outcome, self.arabic);
        }
    }
}

impl Drop for Page {
    fn drop(&mut self) {
        self.answer(Outcome::Failed);
    }
}

#[derive(Clone, Copy)]
enum Outcome {
    SignedIn,
    Canceled,
    Failed,
}

/// The title of the page after a sign-in that worked. The app closes only a window with exactly this title.
pub fn signed_in_title(arabic: bool) -> &'static str {
    if arabic { "HirzPass - تم تسجيل الدخول" } else { "HirzPass - Signed in" }
}

fn respond(mut stream: TcpStream, outcome: Outcome, arabic: bool) -> std::io::Result<()> {
    let (title, text) = match (outcome, arabic) {
        (Outcome::SignedIn, false) => (signed_in_title(false), "You're signed in. You can close this window."),
        (Outcome::SignedIn, true) => (signed_in_title(true), "تم تسجيل دخولك. يمكنك إغلاق هذه النافذة."),
        (Outcome::Canceled, false) => ("HirzPass", "Sign-in was canceled. You can close this window."),
        (Outcome::Canceled, true) => ("HirzPass", "أُلغي تسجيل الدخول. يمكنك إغلاق هذه النافذة."),
        (Outcome::Failed, false) => ("HirzPass", "Sign-in did not work. Go back to HirzPass and try again."),
        (Outcome::Failed, true) => ("HirzPass", "لم ينجح تسجيل الدخول. ارجع إلى HirzPass وحاول مجدداً."),
    };
    // The address holds the used code, so the page takes it out of sight first.
    let script = if matches!(outcome, Outcome::SignedIn) {
        "history.replaceState(null,'','/');window.close()"
    } else {
        "history.replaceState(null,'','/')"
    };
    let style = ":root{color-scheme:light dark}body{display:grid;place-items:center;min-height:100vh;margin:0;padding:24px;box-sizing:border-box;font:17px/1.5 'Segoe UI',sans-serif;text-align:center}";
    let hash = |part: &str| STANDARD.encode(Sha256::digest(part.as_bytes()));
    let (language, direction) = if arabic { ("ar", "rtl") } else { ("en", "ltr") };
    let body = format!(
        "<!doctype html><html lang=\"{language}\" dir=\"{direction}\"><meta charset=\"utf-8\"><title>{title}</title><style>{style}</style><body><p>{text}</p><script>{script}</script></body></html>"
    );
    // The rest of the request is read first. Closing with unread bytes would cut the answer off.
    stream.set_nonblocking(false)?;
    stream.set_read_timeout(Some(Duration::from_millis(50)))?;
    let mut rest = Zeroizing::new([0u8; 4096]);
    for _ in 0..16 {
        if !stream.read(rest.as_mut_slice()).is_ok_and(|read| read == rest.len()) {
            break;
        }
    }
    stream.set_write_timeout(Some(Duration::from_secs(1)))?;
    write!(
        stream,
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Security-Policy: default-src 'none'; script-src 'sha256-{}'; style-src 'sha256-{}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'\r\nX-Content-Type-Options: nosniff\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
        hash(script),
        hash(style),
        body.len()
    )?;
    stream.shutdown(std::net::Shutdown::Write)
}

/// Returns the token with the page that still waits for the app's own checks.
pub fn sign_in(
    client: &Client,
    local_file: Option<&Path>,
    browser: &mut dyn Browser,
) -> Result<(Zeroizing<String>, Page), GoogleError> {
    let settings = configuration(local_file)?;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(|_| GoogleError::Failed)?;
    listener
        .set_nonblocking(true)
        .map_err(|_| GoogleError::Failed)?;
    let port = listener
        .local_addr()
        .map_err(|_| GoogleError::Failed)?
        .port();
    let redirect = format!("http://127.0.0.1:{port}/oauth2callback");
    let state = nonce()?;
    let verifier = Zeroizing::new(nonce()?);
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let mut authorize = Url::parse("https://accounts.google.com/o/oauth2/v2/auth")
        .map_err(|_| GoogleError::Failed)?;
    authorize
        .query_pairs_mut()
        .append_pair("client_id", &settings.client_id)
        .append_pair("redirect_uri", &redirect)
        .append_pair("response_type", "code")
        .append_pair("scope", "openid email")
        .append_pair("prompt", "select_account")
        .append_pair("state", &state)
        .append_pair("code_challenge", &challenge)
        .append_pair("code_challenge_method", "S256");
    browser.open(&authorize)?;
    let (code, page) = wait_for_code(listener, &state, TIMEOUT, browser)?;

    #[derive(Deserialize)]
    struct Answer {
        id_token: Zeroizing<String>,
    }
    let answer = client
        .post("https://oauth2.googleapis.com/token")
        .form(&[
            ("client_id", settings.client_id.as_str()),
            ("client_secret", settings.client_secret.as_str()),
            ("code", code.as_str()),
            ("redirect_uri", redirect.as_str()),
            ("grant_type", "authorization_code"),
            ("code_verifier", verifier.as_str()),
        ])
        .send()
        .and_then(|response| response.error_for_status())
        .and_then(|response| response.json::<Answer>())
        .map_err(|_| GoogleError::Failed)?;
    if answer.id_token.is_empty() {
        return Err(GoogleError::Failed);
    }
    Ok((answer.id_token, page))
}

fn wait_for_code(
    listener: TcpListener,
    state: &str,
    timeout: Duration,
    browser: &mut dyn Browser,
) -> Result<(Zeroizing<String>, Page), GoogleError> {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        let (mut stream, _) = match listener.accept() {
            Ok(connection) => connection,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                // Asked only when no answer is waiting, so a page that just closed after its answer still counts.
                if browser.canceled() {
                    return Err(GoogleError::Canceled);
                }
                thread::sleep(Duration::from_millis(50));
                continue;
            }
            Err(_) => return Err(GoogleError::Failed),
        };
        let request_deadline = deadline.min(Instant::now() + Duration::from_secs(2));
        let result = read_request_line(&mut stream, request_deadline)
            .and_then(|line| parse_callback(&line, state));
        if let Some(callback) = result {
            let mut page = Page { stream: Some(stream), arabic: browser.arabic() };
            return match callback {
                Callback::Code(code) => Ok((code, page)),
                Callback::Canceled => {
                    page.answer(Outcome::Canceled);
                    Err(GoogleError::Canceled)
                }
                Callback::Failed => Err(GoogleError::Failed),
            };
        }
        let text = "Invalid callback.";
        let _ = stream.set_write_timeout(Some(Duration::from_millis(200)));
        let _ = write!(
            stream,
            "HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{text}",
            text.len()
        );
    }
    Err(GoogleError::Timeout)
}

fn read_request_line(stream: &mut TcpStream, deadline: Instant) -> Option<Zeroizing<String>> {
    stream.set_nonblocking(false).ok()?;
    let mut bytes = Zeroizing::new(Vec::new());
    let mut chunk = Zeroizing::new([0u8; 1024]);
    while bytes.len() < 8192 {
        stream
            .set_read_timeout(Some(deadline.checked_duration_since(Instant::now())?))
            .ok()?;
        let read = stream.read(chunk.as_mut_slice()).ok()?;
        if read == 0 {
            return None;
        }
        if let Some(end) = chunk[..read].iter().position(|&byte| byte == b'\n') {
            if bytes.len() + end > 8192 {
                return None;
            }
            bytes.extend_from_slice(&chunk[..end]);
            return Some(Zeroizing::new(std::str::from_utf8(&bytes).ok()?.to_owned()));
        }
        bytes.extend_from_slice(&chunk[..read]);
    }
    None
}

#[derive(Debug)]
enum Callback {
    Code(Zeroizing<String>),
    Canceled,
    Failed,
}

fn parse_callback(request: &str, state: &str) -> Option<Callback> {
    let mut fields = request.split_ascii_whitespace();
    if fields.next()? != "GET" {
        return None;
    }
    let path = fields.next()?;
    if !path.starts_with("/oauth2callback?") {
        return None;
    }
    let url = Url::parse(&format!("http://127.0.0.1{path}")).ok()?;
    if url.path() != "/oauth2callback" || url.fragment().is_some() {
        return None;
    }
    let mut states = url.query_pairs().filter(|(key, _)| key == "state");
    if states.next()?.1 != state || states.next().is_some() {
        return None;
    }
    let mut errors = url.query_pairs().filter(|(key, _)| key == "error");
    let mut codes = url.query_pairs().filter(|(key, _)| key == "code");
    match (errors.next(), codes.next()) {
        (None, Some((_, code))) if !code.is_empty() && codes.next().is_none() => {
            Some(Callback::Code(Zeroizing::new(code.into_owned())))
        }
        (Some((_, error)), None) if error == "access_denied" && errors.next().is_none() => {
            Some(Callback::Canceled)
        }
        (Some(_), None) if errors.next().is_none() => Some(Callback::Failed),
        _ => None,
    }
}

fn nonce() -> Result<String, GoogleError> {
    let mut bytes = Zeroizing::new([0; 32]);
    getrandom::fill(bytes.as_mut_slice()).map_err(|_| GoogleError::Failed)?;
    Ok(URL_SAFE_NO_PAD.encode(bytes.as_slice()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_desktop_configuration_only() {
        assert!(parse_configuration(br#"{"web":{"client_id":"fixture.apps.googleusercontent.com","client_secret":"fixture"}}"#).is_err());
        assert!(parse_configuration(br#"{"installed":{"client_id":"fixture.apps.googleusercontent.com","client_secret":"fixture"}}"#).is_ok());
    }

    #[test]
    fn callbacks_require_the_expected_state_and_an_unambiguous_result() {
        assert!(
            parse_callback("GET /oauth2callback?state=wrong&code=abc HTTP/1.1", "right").is_none()
        );
        assert!(
            parse_callback(
                "GET /oauth2callback?state=right&state=bad&code=abc HTTP/1.1",
                "right"
            )
            .is_none()
        );
        assert!(
            parse_callback(
                "GET /oauth2callback?state=right&code=abc&error=access_denied HTTP/1.1",
                "right"
            )
            .is_none()
        );
        assert!(
            parse_callback(
                "POST /oauth2callback?state=right&code=abc HTTP/1.1",
                "right"
            )
            .is_none()
        );
        assert!(matches!(
            parse_callback(
                "GET /oauth2callback?state=right&error=access_denied HTTP/1.1",
                "right"
            ),
            Some(Callback::Canceled)
        ));
        assert!(matches!(
            parse_callback("GET /oauth2callback?state=right&code=a%2Bb HTTP/1.1", "right"),
            Some(Callback::Code(code)) if code.as_str() == "a+b"
        ));
    }

    #[test]
    fn another_error_of_google_ends_the_sign_in() {
        let read = |query: &str| parse_callback(&format!("GET /oauth2callback?{query} HTTP/1.1"), "right");
        assert!(matches!(read("state=right&error=server_error"), Some(Callback::Failed)));
        assert!(read("state=wrong&error=server_error").is_none());
        assert!(read("state=right&error=server_error&error=access_denied").is_none());
    }

    struct Fixture {
        canceled: bool,
    }

    impl Browser for Fixture {
        fn open(&mut self, _: &Url) -> Result<(), GoogleError> {
            Ok(())
        }
        fn canceled(&mut self) -> bool {
            self.canceled
        }
    }

    fn listener() -> (TcpListener, std::net::SocketAddr) {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        (listener, address)
    }

    fn visit(address: std::net::SocketAddr, query: &'static str) -> thread::JoinHandle<String> {
        thread::spawn(move || {
            let mut stream = TcpStream::connect(address).unwrap();
            write!(
                stream,
                "GET /oauth2callback?{query} HTTP/1.1\r\nHost: localhost\r\nX-Long: {}\r\n\r\n",
                "a".repeat(3000)
            )
            .unwrap();
            let mut answer = String::new();
            stream.read_to_string(&mut answer).unwrap();
            answer
        })
    }

    #[test]
    fn the_page_says_signed_in_only_after_the_app_agrees() {
        for (signed_in, expected) in [(true, "You're signed in."), (false, "Sign-in did not work.")] {
            let (listener, address) = listener();
            let page = visit(address, "state=fixture&code=sample");
            let (code, waiting) =
                wait_for_code(listener, "fixture", Duration::from_secs(3), &mut Fixture { canceled: false }).unwrap();
            assert_eq!(code.as_str(), "sample");
            thread::sleep(Duration::from_millis(100));
            assert!(!page.is_finished());
            waiting.finish(signed_in);
            let answer = page.join().unwrap();
            assert!(answer.contains(expected), "{answer}");
            assert_eq!(answer.contains(signed_in_title(false)), signed_in);
            assert!(!answer.contains("sample"));
        }
    }

    #[test]
    fn a_page_without_an_answer_of_the_app_never_shows_success() {
        let (listener, address) = listener();
        let page = visit(address, "state=fixture&code=sample");
        drop(wait_for_code(listener, "fixture", Duration::from_secs(3), &mut Fixture { canceled: false }).unwrap());
        assert!(page.join().unwrap().contains("Sign-in did not work."));
    }

    #[test]
    fn a_closed_window_ends_the_wait() {
        let (listener, _) = listener();
        let start = Instant::now();
        let result = wait_for_code(listener, "fixture", Duration::from_secs(30), &mut Fixture { canceled: true });
        assert!(matches!(result, Err(GoogleError::Canceled)));
        assert!(start.elapsed() < Duration::from_secs(5));
    }
}
