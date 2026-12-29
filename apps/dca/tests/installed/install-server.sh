#!/usr/bin/env bash
# Use a runner with no user Taskies installation or database.
set -euo pipefail

mapfile -t packages < <(find packages/native/target/release/bundle/deb -maxdepth 1 -name '*.deb')
test "${#packages[@]}" -eq 1
package="$(realpath "${packages[0]}")"
package_name=$(dpkg-deb -f "$package" Package)
sudo apt-get update
sudo apt-get install -y "$package" webkit2gtk-driver xvfb xauth xdg-utils dbus gnome-keyring libglib2.0-bin postgresql-client
installed=$(dpkg-query -L "$package_name")
grep -Fxq /usr/bin/taskies <<< "$installed"
