-- GCRA in whole microseconds. Returns 1 to allow, 0 to block.
-- KEYS[1] theoretical arrival time in microseconds
-- ARGV[1] limit, ARGV[2] window in ms, ARGV[3] burst,
-- ARGV[4] optional time in ms (defaults to the server clock)
local limit = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local burst = tonumber(ARGV[3])
local now = tonumber(ARGV[4])
if not now then
  local t = redis.call('TIME')
  now = t[1] * 1000 + math.floor(t[2] / 1000)
end
now = now * 1000
local interval = math.floor(window * 1000 / limit + 0.5)
local tat = math.max(tonumber(redis.call('GET', KEYS[1]) or '0'), now) + interval
if tat - interval * burst > now then
  return 0
end
redis.call('SET', KEYS[1], string.format('%.0f', tat), 'PX', math.ceil((tat - now) / 1000))
return 1
