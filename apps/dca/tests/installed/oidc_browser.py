"""Private desktop handler. Let Chrome follow the provider back to the installed app."""

from pathlib import Path
import os
import signal
import subprocess
import sys
import tempfile
import time
from urllib.parse import parse_qs, urlsplit


def browse(profile, address):
    url = urlsplit(address)
    query = parse_qs(url.query)
    redirect = urlsplit(query.get("redirect_uri", [""])[0])
    fixture = os.getenv("OIDC_FIXTURE")
    endpoint = ("https", "/api/oidc/authorization") if fixture else ("http", "/auth")
    if ((url.scheme, url.path) != endpoint or url.netloc not in ("127.0.0.1:16581", "127.0.0.1:16583")
            or redirect.scheme != "http" or redirect.hostname != "127.0.0.1"
            or not redirect.port or redirect.path != "/callback"
            or query.get("response_type") != ["code"] or query.get("code_challenge_method") != ["S256"]):
        raise SystemExit("Expected the desktop fixture's loopback authorization request")

    # Record only issuer and client. The app verifies the callback and displays the account.
    # Close this headless Chrome as soon as the test has observed the completed sign-in.
    receipt = profile / "browser.log"
    with tempfile.TemporaryDirectory(prefix="browser-", dir=profile) as directory:
        environment = os.environ.copy()
        flags = []
        if fixture:
            environment["HOME"] = directory
            database = Path(directory) / ".pki/nssdb"
            database.mkdir(parents=True)
            subprocess.run(["certutil", "-N", "-d", f"sql:{database}", "--empty-password"], check=True)
            subprocess.run(["certutil", "-A", "-d", f"sql:{database}", "-n", "Fixture CA",
                            "-t", "C,,", "-i", f"{fixture}/ca.pem"], check=True)
            flags.append("--remote-debugging-port=0")
        with subprocess.Popen([
            "google-chrome", "--headless", "--no-first-run", "--disable-background-networking",
            "--password-store=basic",
            *flags, f"--user-data-dir={directory}", address,
        ], env=environment, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True) as chrome:
            try:
                receipt.write_text(f"{url.netloc} {query['client_id'][0]}")
                if fixture:
                    script = Path(__file__).resolve().parents[3] / "api/tests/authelia/installed.mjs"
                    subprocess.run(["node", script, fixture, f"{directory}/DevToolsActivePort"],
                                   check=True, timeout=45)
                deadline = time.monotonic() + 70
                while receipt.exists() and chrome.poll() is None and time.monotonic() < deadline:
                    time.sleep(0.1)
            finally:
                # Chromium can leave subprocesses writing this profile after its parent exits.
                for sig in (signal.SIGTERM, signal.SIGKILL):
                    try:
                        os.killpg(chrome.pid, sig)
                    except ProcessLookupError:
                        break
                    if sig == signal.SIGTERM:
                        try:
                            chrome.wait(timeout=5)
                        except subprocess.TimeoutExpired:
                            pass


if __name__ == "__main__":
    browse(Path(sys.argv[1]), sys.argv[2])
