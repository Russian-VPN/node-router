export const checks = [
  ['load', 'Нагрузка и память', 'uptime && free -h'],
  ['processes', 'Какие процессы загружают CPU', 'ps -eo pid,user,comm,%cpu,%mem --sort=-%cpu | head -n 16'],
  ['disk', 'Свободное место и inode', 'df -h / && df -i /'],
  ['ports', 'Кто слушает порты TCP и UDP', 'ss -lntup'],
  ['network', 'Ошибки интерфейсов и маршрут по умолчанию', 'ip -s link && ip route show default'],
  ['tcp', 'Соединения и алгоритм TCP', 'ss -s && sysctl net.ipv4.tcp_congestion_control net.core.somaxconn'],
  ['services', 'Службы с ошибками', 'systemctl --failed --no-pager --plain'],
  ['docker', 'Состояние всех контейнеров', 'docker ps -a --format "table {{.Names}}\\t{{.Status}}\\t{{.Ports}}"'],
];
