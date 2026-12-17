for f in /opt/node-router-remna/*/Caddyfile /etc/caddy/Caddyfile /etc/nginx/sites-enabled/* /etc/nginx/conf.d/*.conf /opt/node-router-cdn/current/haproxy/haproxy.cfg /etc/haproxy/haproxy.cfg; do
  [ -f "$f" ] && [ -r "$f" ] || continue
  case "$f" in
    *Caddyfile) kind=Caddy ;;
    *haproxy.cfg) kind=HAProxy ;;
    *) kind=Nginx ;;
  esac
  awk -v k="$kind" '
    /^[[:space:]]*#/ {next}
    /header Upgrade websocket|proxy_set_header Upgrade .*upgrade/ {ws=1}
    /reverse_proxy 127[.]0[.]0[.]1:|proxy_pass http:\/\/127[.]0[.]0[.]1:/ {
      split($0,a,"127[.]0[.]0[.]1:"); port=int(a[2])
    }
    /listen .*443 .*ssl|^https:\/\/[^: ]+ *[{]/ {tls=1}
    /bind 127[.]0[.]0[.]1|listen 127[.]0[.]0[.]1:/ {localbind=1}
    /proxy_protocol/ {proxy=1}
    /req[.]ssl_sni/ {sni=1}
    $1=="use_backend" && $5=="req.ssl_sni" && $6=="-i" {domain[$2]=$7}
    $1=="backend" {backend=$2}
    k=="HAProxy" && $1=="server" && $2=="origin" && domain[backend] {
      print k,"sni",domain[backend],$3; found=1
    }
    END {
      if(ws && tls && port>0 && port<65536) print k,"ws",port
      if(localbind && proxy) print k,"fallback"
      if(sni && !found && k=="HAProxy") print k,"sni"
    }' "$f"
done
