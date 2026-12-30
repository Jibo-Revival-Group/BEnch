#!/bin/sh
# quiet-fan against pretend sensors and a pretend body service: quiet, warm, cool again, lost sensor, no sensors, body service down, stop.
set -eu
cd "$(dirname "$0")/.."
SRC=$PWD/usr/local/bin/quiet-fan; T=$(mktemp -d); Q=
trap '[ -z "$Q" ] || { kill $Q; wait $Q; } 2>/dev/null || :; rm -rf "$T"' EXIT
mkdir $T/bin
cat > $T/bin/curl <<'C'
#!/bin/sh
[ -e "$D/down" ] && exit 7
for a; do case "$a" in '{'*) echo "$a" >> $D/posts; p=$(echo "$a" | sed 's/.*fan_speed":\([0-9.]*\).*/\1/'); awk "BEGIN{printf \"%d\n\", $p*255+.5}" > $D/pwm ;; esac; done
echo '{"lcd_backlight":0.4,"fan_mode":1,"fan_speed":0.4}'
C
printf '#!/bin/sh\nexit 0\n' > $T/bin/logger; chmod +x $T/bin/*
sed -e "s#^P=.*#P=$T/pwm#; s#^CURRENT=.*#CURRENT=$T/cur#; s#^Z=.*#Z=$T/z#; s#^H=.*#H=$T/h#; s#^LOG=.*#LOG=$T/log#; s#^INTERVAL=.*#INTERVAL=0.1#; s#^PATH=.*#PATH=$T/bin:\$PATH#" $SRC > $T/qf
export D=$T
is() { i=0; while [ $i -lt 40 ]; do [ "$(cat $T/pwm)" = "$1" ] && break; sleep 0.1; i=$((i + 1)); done; [ "$(cat $T/pwm)" = "$1" ] || { echo "FAIL $2: fan $(cat $T/pwm), want $1"; exit 1; }; }
stays() { sleep 0.7; [ "$(cat $T/pwm)" = "$1" ] || { echo "FAIL $2: fan $(cat $T/pwm), want $1"; exit 1; }; }
echo 175 > $T/pwm; echo 62 > $T/cur; : > $T/log; for i in 0 1 2 3 4 5; do mkdir $T/z$i; echo 40000 > $T/z$i/temp; done
for i in 1 2 3 4 5 6; do echo 45000 > $T/h${i}_input; done; echo 0 > $T/h5_input
sh $T/qf & Q=$!
stays 175 "a sensor not up yet after power-on"; [ ! -s $T/log ]
echo 45000 > $T/h5_input; is 102 quiet
echo 200 > $T/pwm; is 102 "someone else changed the fan"
echo 55000 > $T/z0/temp; is 255 "board warm"
echo 51000 > $T/z0/temp; stays 255 "less than 5 under"
echo 49000 > $T/z0/temp; is 102 "cool again"
[ "$(grep -c 'WARM board=55 ' $T/log)" = 1 ]; [ "$(grep -c COOL $T/log)" = 1 ]
rm $T/h2_input; is 255 "sensor lost"; echo junk > $T/h2_input; stays 255 "sensor nonsense"; echo 45000 > $T/h2_input; is 102 "sensor back"
touch $T/down; echo 80000 > $T/h1_input; is 255 "warm with the body service down"; rm $T/down; echo 45000 > $T/h1_input; is 102 "after that"
i=0; while [ $i -lt 450 ]; do echo x; i=$((i + 1)); done >> $T/log; echo 70000 > $T/z1/temp; is 255 "cpu warm"; sleep 0.3; [ "$(wc -l < $T/log)" -le 201 ]
kill $Q; wait $Q || :; Q=; is 175 "stopped"; tail -1 $T/posts | grep -q '"fan_mode":0'
rm $T/h*_input; echo 102 > $T/pwm; sh $T/qf & Q=$!; is 175 "a Jibo without these sensors keeps the old speed"; stays 175 "and stays there"
echo "PASS quiet fan"
