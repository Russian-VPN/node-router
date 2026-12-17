# Output allowlisted site metadata only. Fields are ASCII tab-separated.
function domain(s, a, i, n) {
  if (length(s) > 253) return 0
  n = split(tolower(s), a, ".")
  if (n < 2 || length(a[n]) < 2 || a[n] !~ /^[a-z]/) return 0
  for (i = 1; i <= n; i++)
    if (length(a[i]) > 63 || a[i] !~ /^[a-z0-9][a-z0-9-]*$/) return 0
  return 1
}
function path_label(s) {
  if (s == "" || s == "/" || s == "*" || s == "/*") return "/"
  if (s ~ /^\/(api|assets|static|docs|health|ws|sub|cabinet|auth|admin|web)(\/\*?|\*)?$/) return s
  return "other"
}
function emit(action, target, item) {
  item = route "\t" action "\t" target
  if (!(item in seen)) {
    seen[item] = 1
    rules[++nr] = item
  }
}
function clear_site(i) {
  for (i in domains) delete domains[i]
  for (i in rules) delete rules[i]
  for (i in seen) delete seen[i]
  nd = nr = local = 0
  route = "/"
  tls = (kind == "Caddy")
  port = tls ? 443 : 80
}
/^[[:space:]]*#/ { next }
{
  line = $0
  sub(/#.*/, "", line)
  sub(/^[[:space:]]+/, "", line)
  sub(/[[:space:];]+$/, "", line)
  if (!length(line)) next
  count = split(line, words, /[[:space:]]+/)
  key = words[1]
  if (depth == 0 && line ~ /{$/) {
    clear_site()
    site = 1
    if (kind == "Caddy") {
      label = substr(line, 1, length(line)-1)
      count_addr = split(label, labels, /[ ,[:space:]]+/)
      for (j = 1; j <= count_addr; j++) {
        label = labels[j]
        if (label ~ /^http:\/\//) { port = 80; tls = 0 }
        sub(/^.*:\/\//, "", label)
        count_parts = split(label, addr, ":")
        if (domain(addr[1])) domains[++nd] = tolower(addr[1])
        if (count_parts == 2 && addr[2] ~ /^[0-9]+$/) port = addr[2] + 0
      }
    }
  }
  if (site) {
    if (key == "server_name") {
      for (j = 2; j <= count; j++) if (domain(words[j])) domains[++nd] = tolower(words[j])
    } else if (key == "listen" && count > 1) {
      p = words[2]
      sub(/^.*:/, "", p)
      ssl = (line ~ /(^|[[:space:]])ssl($|[[:space:]])/)
      if (p ~ /^[0-9]+$/ && (ssl || !tls)) {
        port = p + 0
        tls = ssl
        local = (words[2] ~ /^127\.|^\[::1\]/)
      }
    } else if (key == "bind" && line ~ /(^|[[:space:]])127\.0\.0\.1($|[[:space:]])/) local = 1
    else if (key ~ /^(location|handle|handle_path)$/ && line ~ /{$/) route = path_label(count > 2 ? words[count-1] : "/")
    else if (key ~ /^(reverse_proxy|proxy_pass|php_fastcgi|fastcgi_pass)$/) {
      for (j = 2; j <= count; j++) {
        target = words[j]
        sub(/^https?:\/\//, "", target)
        sub(/\/.*/, "", target)
        if (length(target) <= 259 && target ~ /^[a-zA-Z0-9_.-]+(:[0-9]+)?$/) {
          count_parts = split(target, addr, ":")
          if (length(addr[1]) <= 253 && (count_parts < 2 || length(addr[2]) <= 5))
            emit(key ~ /fastcgi/ ? "fastcgi" : "proxy", target)
        }
      }
    } else if (key ~ /^(root|file_server|alias)$/) emit("site", "")
    else if (key ~ /^(return|redir)$/ && line ~ /https:\/\//) emit("https", "")
  }
  depth += gsub(/{/, "", line) - gsub(/}/, "", line)
  if (depth <= 1) route = "/"
  if (depth <= 0) {
    depth = 0
    if (site && nd && port > 0 && port <= 65535) {
      printf "S\t%d\t%d\t%d", port, tls, local
      for (j = 1; j <= nd; j++) printf "\t%s", domains[j]
      printf "\n"
      for (j = 1; j <= nr; j++) print "R\t" rules[j]
    }
    site = 0
  }
}
