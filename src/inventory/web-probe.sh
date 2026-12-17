# Run read-only under the SSH account; no raw config or mount paths leave the host.
set -eu
export LC_ALL=C
seen=0
scan() {
  kind=$1 source=$2 file=$3
  [ "$seen" -lt 60 ] && [ -f "$file" ] && [ -r "$file" ] || return 0
  size=$(wc -c < "$file") || return 0
  [ "$size" -le 512000 ] || return 0
  hash=$(sha256sum < "$file") || return 0
  hash=$(printf '%s\n' "$hash" | cut -d' ' -f1)
  seen=$((seen + 1))
  printf 'F\t%s\t%s\t%s\n' "$kind" "$source" "$hash"
  head -c 512000 "$file" | awk -v kind="$kind" "$parser"
}
for pair in nginx:Nginx caddy:Caddy apache2:Apache haproxy:HAProxy traefik:Traefik; do
  if command -v "${pair%:*}" >/dev/null 2>&1; then
    printf 'I\t%s\n' "${pair#*:}"
  fi
done
for f in /etc/nginx/sites-enabled/* /etc/nginx/conf.d/*.conf; do scan Nginx Host "$f"; done
for f in /etc/caddy/Caddyfile /opt/node-router-remna/*/Caddyfile /opt/node-router-cdn/current/caddy/Caddyfile; do scan Caddy Host "$f"; done
if command -v docker >/dev/null 2>&1; then
  TAB=$(printf '\t')
  timeout 2 docker ps --format '{{.ID}} {{.Image}}' 2>/dev/null | head -60 |
  while read -r cid image; do
    case "$cid" in ''|*[!a-f0-9]*) continue;; esac
    case "$image" in *nginx*|*caddy*) ;; *) continue;; esac
    timeout 2 docker inspect --format '{{range .Mounts}}{{printf "%s\t%s\n" .Destination .Source}}{{end}}' "$cid" 2>/dev/null || :
  done | while IFS="$TAB" read -r dest src; do
    case "$src" in /*) ;; *) continue;; esac
    case "$dest" in
      /etc/caddy|/etc/caddy/) scan Caddy Docker "$src/Caddyfile";;
      /etc/caddy/Caddyfile) scan Caddy Docker "$src";;
      /etc/nginx/conf.d|/etc/nginx/conf.d/) for f in "$src"/*.conf; do scan Nginx Docker "$f"; done;;
      /etc/nginx/conf.d/*.conf) scan Nginx Docker "$src";;
    esac
  done
fi
