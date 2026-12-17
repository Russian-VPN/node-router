# Receives two lines: "-" for absent, or "+" followed by base64 content.
set -eu
umask 077
file=/etc/nginx/conf.d/90-node-router.conf
dir=$(dirname "$file")
test -d "$dir" && command -v nginx >/dev/null || exit 2
exec 9>/run/node-router-web.lock
flock -n 9 || exit 2
work=$(mktemp -d "$dir/.node-router.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
read -r expected
read -r desired
decode() {
  case "$1" in
    -) ;;
    +*) printf '%s' "${1#?}" | base64 -d > "$2";;
    *) return 1;;
  esac
}
decode "$expected" "$work/expected"
decode "$desired" "$work/desired"

if test -L "$file" ||
  { test -e "$file" && ! test -f "$file"; } ||
  { test "$expected" = - && test -e "$file"; } ||
  { test "$expected" != - && ! cmp -s -- "$work/expected" "$file"; }; then
  printf 'conflict\n'
  exit
fi
if test "$expected" = "$desired"; then
  printf 'unchanged\n'
  exit
fi
# Both temp files and destination are on the same filesystem.
replace() {
  if test -e "$1"; then
    sync -f "$1" && mv -fT -- "$1" "$file"
  else
    rm -f -- "$file"
  fi
}
reload() {
  timeout 12 nginx -t >/dev/null 2>&1 && timeout 12 systemctl reload nginx >/dev/null 2>&1
}
replace "$work/desired" || exit 2
if reload; then
  printf 'applied\n'
elif replace "$work/expected" && reload; then
  printf 'restored\n'
else
  printf 'unknown\n'
fi
