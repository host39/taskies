#!/usr/bin/env bash
# Use a runner with no user Taskies installation or database.
set -euo pipefail

mapfile -t packages < <(find packages/native/target/release/bundle/deb -maxdepth 1 -name '*.deb')
test "${#packages[@]}" -eq 1
package="$(realpath "${packages[0]}")"
package_name=$(dpkg-deb -f "$package" Package)
sudo apt-get update
sudo apt-get install -y "$package" webkit2gtk-driver xvfb xauth xdg-utils dbus libglib2.0-bin postgresql-client
installed=$(dpkg-query -L "$package_name")
grep -Fxq /usr/bin/taskies <<< "$installed"

image=postgres:18.6@sha256:e3d24f6906d0760bf4da0dae872415391ededefad23fd471c47dc53b0ddf3c42
export DB_HOST=127.0.0.1 DB_USER=postgres DB_PASSWORD=postgres
database=$(docker run --detach --rm --publish 127.0.0.1::5432 -e POSTGRES_PASSWORD="$DB_PASSWORD" "$image")
trap 'docker rm -f "$database" >/dev/null 2>&1 || true' EXIT
endpoint=$(docker port "$database" 5432/tcp)
export DB_PORT="${endpoint##*:}"
for _ in $(seq 1 60); do
  if docker exec "$database" pg_isready -h 127.0.0.1 -U "$DB_USER" -d postgres >/dev/null 2>&1; then break; fi
  sleep 1
done
docker exec "$database" pg_isready -h 127.0.0.1 -U "$DB_USER" -d postgres

bash apps/web/tests/support/taskies-server.sh \
  xvfb-run -a -s '-screen 0 1280x900x24' \
  python3 apps/dca/tests/installed/encrypted_attachment.py /usr/bin/taskies
