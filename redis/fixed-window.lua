-- Fixed window. Returns 1 to allow, 0 to block.
-- KEYS[1] counter key
-- ARGV[1] limit, ARGV[2] window in ms, ARGV[3] "epoch" or "first",
-- ARGV[4] optional time in ms (defaults to the server clock)
local limit = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local now = tonumber(ARGV[4])
if not now then
  local t = redis.call('TIME')
  now = t[1] * 1000 + math.floor(t[2] / 1000)
end
local key = KEYS[1]
if ARGV[3] == 'epoch' then
  -- The braces keep the derived key in the same Redis Cluster slot.
  key = '{' .. key .. '}:' .. string.format('%.0f', math.floor(now / window))
end
local count = tonumber(redis.call('GET', key) or '0')
if count >= limit then
  return 0
end
if redis.call('INCR', key) == 1 then
  redis.call('PEXPIRE', key, window)
end
return 1
