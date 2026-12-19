# Summarises Claude Code transcripts (*.jsonl): one line per hour bucket
#   H <yyyy-mm-ddThh> <weighted units> <raw tokens> <requests>
# and one timing line
#   G <active seconds> <counted gaps>
function num(s, key,   r) {
  if (match(s, "\"" key "\":[0-9]+")) { r = substr(s, RSTART, RLENGTH); sub(/.*:/, "", r); return r + 0 }
  return 0
}
function days(y, m, d) { if (m <= 2) { y--; m += 12 } return 365*y + int(y/4) - int(y/100) + int(y/400) + int((153*(m-3)+2)/5) + d }
function epoch(ts) {
  return days(substr(ts,1,4)+0, substr(ts,6,2)+0, substr(ts,9,2)+0) * 86400 + substr(ts,12,2)*3600 + substr(ts,15,2)*60 + substr(ts,18,2)
}
FNR == 1 { prev = 0 }
index($0, "\"type\":\"assistant\"") && index($0, "\"usage\":{") {
  id = ""
  if (match($0, /"requestId":"[^"]+"/)) id = substr($0, RSTART, RLENGTH)
  else if (match($0, /"id":"msg_[^"]+"/)) id = substr($0, RSTART, RLENGTH)
  if (id != "" && (id in seen)) next
  if (id != "") seen[id] = 1
  if (!match($0, /"timestamp":"[^"]+"/)) next
  ts = substr($0, RSTART + 13, RLENGTH - 14)
  if (!match($0, /"usage":\{[^}]*/)) next
  u = substr($0, RSTART, RLENGTH)
  i = num(u, "input_tokens"); cc = num(u, "cache_creation_input_tokens")
  cr = num(u, "cache_read_input_tokens"); o = num(u, "output_tokens")
  raw = i + cc + cr + o
  if (raw == 0) next
  k = substr(ts, 1, 13)
  W[k] += i + 1.25*cc + 0.1*cr + 5*o; R[k] += raw; N[k]++
  t = epoch(ts)
  if (prev > 0) { g = t - prev; if (g > 0 && g <= 300) { act += g; gaps++ } }
  prev = t
}
END {
  for (k in W) printf "H %s %.0f %.0f %d\n", k, W[k], R[k], N[k]
  printf "G %.0f %d\n", act, gaps
}
