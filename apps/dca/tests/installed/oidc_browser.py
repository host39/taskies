"""Private desktop handler. Let Chrome follow the provider back to the installed app."""

from pathlib import Path
import subprocess
import sys
import tempfile
import time
from urllib.parse import parse_qs, urlsplit


def browse(profile, address):
    url = urlsplit(address)
    query = parse_qs(url.query)
    redirect = urlsplit(query.get("redirect_uri", [""])[0])
    if (url.scheme != "http" or url.hostname != "127.0.0.1" or url.path != "/auth"
            or redirect.scheme != "http" or redirect.hostname != "127.0.0.1"
            or not redirect.port or redirect.path != "/callback"
            or query.get("response_type") != ["code"] or query.get("code_challenge_method") != ["S256"]):
        raise SystemExit("Expected the desktop fixture's loopback authorization request")

    # Record only issuer and client. The app verifies the callback and displays the account.
    # Close this headless Chrome as soon as the test has observed the completed sign-in.
    receipt = profile / "browser.log"
    with tempfile.TemporaryDirectory(prefix="browser-", dir=profile) as directory, subprocess.Popen([
        "google-chrome", "--headless", "--no-first-run", "--disable-background-networking",
        f"--user-data-dir={directory}", address,
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as chrome:
        try:
            receipt.write_text(f"{url.netloc} {query['client_id'][0]}")
            deadline = time.monotonic() + 70
            while receipt.exists() and chrome.poll() is None and time.monotonic() < deadline:
                time.sleep(0.1)
        finally:
            chrome.terminate()
            try:
                chrome.wait(timeout=5)
            except subprocess.TimeoutExpired:
                chrome.kill()


if __name__ == "__main__":
    browse(Path(sys.argv[1]), sys.argv[2])
