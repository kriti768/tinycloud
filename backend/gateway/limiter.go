package gateway

import (
	"context"
	"fmt"
	"time"

	"github.com/redis/go-redis/v9"
)

const tokenBucketLua = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refill_rate = tonumber(ARGV[2]) -- tokens per second
local now = tonumber(ARGV[3]) -- float representation of Unix timestamp

local rate_limit = redis.call('HMGET', key, 'tokens', 'last_updated')
local tokens = tonumber(rate_limit[1])
local last_updated = tonumber(rate_limit[2])

if not tokens then
    tokens = capacity
    last_updated = now
else
    local time_passed = now - last_updated
    if time_passed > 0 then
        tokens = math.min(capacity, tokens + (time_passed * refill_rate))
        last_updated = now
    end
end

if tokens >= 1 then
    tokens = tokens - 1
    redis.call('HMSET', key, 'tokens', tokens, 'last_updated', last_updated)
    -- Expire key after bucket would fully refill to save Redis memory
    local expire_time = math.ceil(capacity / refill_rate)
    redis.call('EXPIRE', key, expire_time)
    return {1, tokens} -- 1 for allowed, and return remaining tokens
else
    redis.call('HMSET', key, 'tokens', tokens, 'last_updated', last_updated)
    return {0, tokens} -- 0 for rate-limited, and return remaining tokens (which will be < 1)
end
`

type Limiter struct {
	client     *redis.Client
	capacity   int
	refillRate float64 // tokens per second
	luaSHA     string
}

func NewLimiter(client *redis.Client, capacity int, refillRate float64) *Limiter {
	// Pre-load the script to optimize execution
	sha, err := client.ScriptLoad(context.Background(), tokenBucketLua).Result()
	if err != nil {
		// Fallback to evaluating raw script if pre-load fails
		sha = ""
	}

	return &Limiter{
		client:     client,
		capacity:   capacity,
		refillRate: refillRate,
		luaSHA:     sha,
	}
}

// Allow checks if the IP is allowed to proceed and returns (allowed, remainingTokens, error)
func (l *Limiter) Allow(ctx context.Context, ip string) (bool, float64, error) {
	key := fmt.Sprintf("rate_limit:%s", ip)
	now := float64(time.Now().UnixNano()) / 1e9

	var res interface{}
	var err error

	if l.luaSHA != "" {
		res, err = l.client.EvalSha(ctx, l.luaSHA, []string{key}, l.capacity, l.refillRate, now).Result()
		if err != nil {
			// If script was lost in Redis (e.g. restart), re-evaluate raw script
			res, err = l.client.Eval(ctx, tokenBucketLua, []string{key}, l.capacity, l.refillRate, now).Result()
		}
	} else {
		res, err = l.client.Eval(ctx, tokenBucketLua, []string{key}, l.capacity, l.refillRate, now).Result()
	}

	if err != nil {
		return false, 0, err
	}

	// Redis returns arrays as []interface{}
	arr, ok := res.([]interface{})
	if !ok || len(arr) < 2 {
		return false, 0, fmt.Errorf("unexpected Redis response format")
	}

	allowedInt, ok1 := arr[0].(int64)
	remainingStr, ok2 := arr[1].(string) // float values in redis return as string/float depending on parsing

	var remaining float64
	if ok2 {
		fmt.Sscanf(remainingStr, "%f", &remaining)
	} else {
		// sometimes redis converts float to int64 or float64 interface
		if valFloat, ok := arr[1].(float64); ok {
			remaining = valFloat
		} else if valInt, ok := arr[1].(int64); ok {
			remaining = float64(valInt)
		}
	}

	if !ok1 {
		return false, 0, fmt.Errorf("unexpected response type for allowance")
	}

	return allowedInt == 1, remaining, nil
}

// UpdateConfig allows changing limits dynamically on the fly
func (l *Limiter) UpdateConfig(capacity int, refillRate float64) {
	l.capacity = capacity
	l.refillRate = refillRate
}
