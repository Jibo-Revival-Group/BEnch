#!/bin/sh
# Services only Jibo uses never answer the network, with Advanced Security Mode on, off, and after the firewall is reset.
# Real iptables between two throwaway network namespaces; nothing outside them changes. Needs root.
set -eu
cd "$(dirname "$0")/.."
if [ "${1:-}" != inside ]; then exec unshare -n sh "$0" inside; fi
T=$(mktemp -d); LAN=; WEB=
trap 'kill $LAN $WEB 2>/dev/null || :; rm -rf "$T"' EXIT
unshare -n sleep 120 & LAN=$!
sleep 1
lan() { nsenter -t $LAN -n "$@"; }
ip link set lo up
ip link add robot type veth peer name laptop
ip link set laptop netns $LAN
ip addr add 10.9.9.1/24 dev robot; ip -6 addr add fd09::1/64 dev robot nodad; ip link set robot up
lan ip link set lo up; lan ip addr add 10.9.9.2/24 dev laptop; lan ip -6 addr add fd09::2/64 dev laptop nodad; lan ip link set laptop up
python3 - <<'PY' & WEB=$!
import socket, threading, time
def serve(s):
    while True: s.accept()[0].close()
for port in (22, 8089, 8123, 8181, 8488, 8585, 8668, 8778):
    s = socket.create_server(('::', port), family=socket.AF_INET6, dualstack_ipv6=True)
    threading.Thread(target=serve, args=(s,), daemon=True).start()
time.sleep(120)
PY
sleep 1
cat > "$T/ask.py" <<'PY'
import socket, sys
host, want = sys.argv[1], sys.argv[2] == 'open'
for port in sys.argv[3:]:
    try: socket.create_connection((host, int(port)), 0.7).close(); got = True
    except OSError: got = False
    assert got == want, '%s:%s should be %s' % (host, port, sys.argv[2])
PY
OWN="8181 8488 8585 8668 8778"
ask() { python3 "$T/ask.py" "$@"; }
round() { ADVSEC_DIR="$T" ADVSEC_ONCE=1 sh usr/local/bin/advanced-security 2>/dev/null; }
private() {
    for a in 10.9.9.1 fd09::1; do lan python3 "$T/ask.py" $a closed $OWN; ask $a open $OWN; done # he may use his own address
    ask 127.0.0.1 open $OWN; ask ::1 open $OWN
}
lan python3 "$T/ask.py" 10.9.9.1 open $OWN                                   # the hole, before
round; round; private; lan python3 "$T/ask.py" 10.9.9.1 open 22 8089 8123    # mode off: SSH, Home Assistant speech and BEacon stay
[ "$(iptables -S INPUT | grep -c JIBO_ONLY)" = 1 ]                            # no rules piling up
echo '{"enabled": true}' > "$T/advanced-security.json"
round; private; lan python3 "$T/ask.py" 10.9.9.1 closed 22 8089; lan python3 "$T/ask.py" 10.9.9.1 open 8123
echo '{"enabled": false}' > "$T/advanced-security.json"
round; private; lan python3 "$T/ask.py" 10.9.9.1 open 22 8089 8123
iptables -F; iptables -X; round; private                                      # something else reset the firewall
echo "PASS only Jibo reaches his own services"
