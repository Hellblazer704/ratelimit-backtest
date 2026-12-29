-- Fixed window. Returns 1 to allow, 0 to block.
-- KEYS[1] hash holding the window's start and count
-- ARGV[1] limit, ARGV[2] window in ms, ARGV[3] "epoch" or "first",
-- ARGV[4] optional time in ms (defaults to the server clock)
--
-- The start is stored instead of relying on key expiry. In the millisecond a
-- key is due, Redis still returns it to a reader, but its background cleanup
-- may already have deleted it, so expiry alone gives either answer.
local limit = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local now = tonumber(ARGV[4])
if not now then
  local t = redis.call('TIME')
  now = t[1] * 1000 + math.floor(t[2] / 1000)
end
local s = redis.call('HMGET', KEYS[1], 's', 'c')
local start, count = tonumber(s[1]), tonumber(s[2])
if not start or now >= start + window then
  start, count = now, 0
  if ARGV[3] == 'epoch' then
    start = now - now % window
  end
end
if count >= limit then
  return 0
end
redis.call('HSET', KEYS[1], 's', string.format('%.0f', start), 'c', count + 1)
redis.call('PEXPIRE', KEYS[1], window + 1)
return 1
