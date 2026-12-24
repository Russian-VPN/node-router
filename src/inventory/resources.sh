# Read-only. No GPU tools or insufficient permission must not look like 0% load.
export LC_ALL=C
sample() {
  awk '/^cpu / {for(i=2;i<=9;i++) total+=$i; printf "%.0f %.0f\n",total,$5+$6; exit}' /proc/stat
}
# Measure only default-route interfaces. Counting veths and bridges as well
# would count forwarded traffic multiple times. Dual-stack interfaces count once.
network() {
  awk 'NR == 1 {print "uptime", $1}' /proc/uptime
  {
    awk '$2 == "00000000" && $8 == "00000000" {print $1}' /proc/net/route
    awk '$1 ~ /^0+$/ && $2 == "00" {print $10}' /proc/net/ipv6_route
  } 2>/dev/null | awk -v label="$1" '
    FILENAME == "-" {if ($1 != "lo") devices[$1] = 1; next}
    {sub(/:/, " "); if ($1 in devices) print label, $1, $2, $10}
  ' - /proc/net/dev
}
before=$(sample)
network net0
sleep 0.4
network net1
after=$(sample)
echo "ticks $before $after"
awk -F ': ' '/^model name|^Hardware/ {print "model " $2; exit}' /proc/cpuinfo
awk '/^MemTotal:/ {print "total",$2} /^MemAvailable:/ {print "available",$2}' /proc/meminfo
lscpu -p=SOCKET,CORE 2>/dev/null | awk '!/^#/ {a[$0]=1} END {if(length(a)) print "cores",length(a)}'
df -Pk -l | awk 'NR>1 && $1 ~ /^\/dev\// && !seen[$1]++ {print "disk",$6,$2,$3}' | head -40
if command -v nvidia-smi >/dev/null; then
  timeout 2 nvidia-smi --query-gpu=name,utilization.gpu --format=csv,noheader,nounits | sed 's/^/gpu /'
elif [ -d /sys/bus/pci/devices ]; then
  echo 'pci checked'
  for card in /sys/bus/pci/devices/*; do
    case $(cat "$card/class" 2>/dev/null) in
      0x03*)
        name=$(lspci -s "${card##*/}" 2>/dev/null | cut -d: -f4-)
        echo "gpu ${name:-GPU ${card##*/}}, $(cat "$card/gpu_busy_percent" 2>/dev/null || echo unknown)" ;;
    esac
  done
fi
if [ -r /etc/os-release ]; then
  . /etc/os-release
  echo "platform $ID-$VERSION_ID"
fi
echo "kernel $(uname -r)"
echo "user $(id -un)"
echo "tcp $(cat /proc/sys/net/ipv4/tcp_congestion_control)"
echo "fail2ban $(systemctl is-active fail2ban 2>/dev/null)"
if command -v docker >/dev/null; then
  if timeout 2 docker info --format '{{.ServerVersion}}' >/dev/null 2>&1; then echo 'engine ready'
  elif systemctl is-active --quiet docker; then echo 'engine denied'
  else echo 'engine stopped'; fi
  docker compose version >/dev/null 2>&1 && echo 'compose ready'
else echo 'engine absent'; fi
exit 0
