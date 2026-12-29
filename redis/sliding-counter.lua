-- Sliding window counter. Returns 1 to allow, 0 to block.
-- KEYS[1] hash holding the window index, current count and previous count
-- ARGV[1] limit, ARGV[2] window in ms, ARGV[3] "allowed" or "all",
-- ARGV[4] optional time in ms (defaults to the server clock)
local limit = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local now = tonumber(ARGV[4])
if not now then
  local t = redis.call('TIME')
  now = t[1] * 1000 + math.floor(t[2] / 1000)
end
local index = math.floor(now / window)
local elapsed = now % window
local s = redis.call('HMGET', KEYS[1], 'i', 'c', 'p')
local current, previous = 0, 0
if s[1] then
  local age = index - tonumber(s[1])
  if age == 0 then
    current, previous = tonumber(s[2]), tonumber(s[3])
  elseif age == 1 then
    previous = tonumber(s[2])
  end
end
-- Both sides are multiplied by the window, so there is no rounding.
local blocked = previous * (window - elapsed) + (current + 1) * window > limit * window
if not blocked or ARGV[3] == 'all' then
  redis.call('HSET', KEYS[1], 'i', string.format('%.0f', index), 'c', current + 1, 'p', previous)
  redis.call('PEXPIRE', KEYS[1], window * 2)
end
return blocked and 0 or 1
