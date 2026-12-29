-- Sliding log. Returns 1 to allow, 0 to block.
-- KEYS[1] list of request times, oldest first
-- ARGV[1] limit, ARGV[2] window in ms, ARGV[3] "allowed" or "all",
-- ARGV[4] optional time in ms (defaults to the server clock)
local limit = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local now = tonumber(ARGV[4])
if not now then
  local t = redis.call('TIME')
  now = t[1] * 1000 + math.floor(t[2] / 1000)
end
local oldest = redis.call('LINDEX', KEYS[1], 0)
while oldest and tonumber(oldest) <= now - window do
  redis.call('LPOP', KEYS[1])
  oldest = redis.call('LINDEX', KEYS[1], 0)
end
local blocked = redis.call('LLEN', KEYS[1]) >= limit
if not blocked or ARGV[3] == 'all' then
  redis.call('RPUSH', KEYS[1], string.format('%.0f', now))
  -- Only the newest `limit` times can matter.
  redis.call('LTRIM', KEYS[1], -limit, -1)
  redis.call('PEXPIRE', KEYS[1], window)
end
return blocked and 0 or 1
