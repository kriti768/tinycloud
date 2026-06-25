package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

type Proxy struct {
	target      *url.URL
	reverseProxy *httputil.ReverseProxy
	limiter     *Limiter
	redisClient *redis.Client
	kafkaProd   *Producer
}

// List of mock countries to simulate geo mapping on the dashboard
var countries = []string{"US", "GB", "DE", "IN", "JP", "FR", "BR", "CA", "CN", "RU", "AU", "ZA"}

func NewProxy(targetURL string, limiter *Limiter, rClient *redis.Client, kProd *Producer) (*Proxy, error) {
	parsedURL, err := url.Parse(targetURL)
	if err != nil {
		return nil, err
	}

	rp := httputil.NewSingleHostReverseProxy(parsedURL)

	// Custom Director to ensure correct routing headers
	originalDirector := rp.Director
	rp.Director = func(req *http.Request) {
		originalDirector(req)
		req.Header.Set("X-Forwarded-Host", req.Header.Get("Host"))
		req.Host = parsedURL.Host
	}

	// Silence default reverse proxy error logging since we handle it
	rp.ErrorLog = log.New(io.Discard, "", 0)

	return &Proxy{
		target:       parsedURL,
		reverseProxy: rp,
		limiter:      limiter,
		redisClient:  rClient,
		kafkaProd:    kProd,
	}, nil
}

// Helper to get client IP, respecting proxy headers
func getClientIP(r *http.Request) string {
	xff := r.Header.Get("X-Forwarded-For")
	if xff != "" {
		parts := strings.Split(xff, ",")
		return strings.TrimSpace(parts[0])
	}
	ip, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return ip
}

// Simulates geo location by hashing the client IP to get a consistent mock country code
func getMockCountry(ip string) string {
	var hash uint32
	for i := 0; i < len(ip); i++ {
		hash = 31*hash + uint32(ip[i])
	}
	idx := hash % uint32(len(countries))
	return countries[idx]
}

func (p *Proxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// Global CORS handler to facilitate local frontend developer simulations
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Headers", "*")
	w.Header().Set("Access-Control-Allow-Methods", "*")
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusOK)
		return
	}

	startTime := time.Now()
	ip := getClientIP(r)
	country := getMockCountry(ip)
	ctx := r.Context()

	// Read Request Body (buffered for analysis and logging)
	var bodyBytes []byte
	if r.Body != nil {
		bodyBytes, _ = io.ReadAll(r.Body)
		r.Body = io.NopCloser(bytes.NewBuffer(bodyBytes)) // put it back for reverse proxy
	}
	payload := string(bodyBytes)

	// Direct endpoint to dynamically update rate limit configurations
	if r.URL.Path == "/api/config" {
		if r.Method == http.MethodPost {
			var cfg struct {
				Capacity   int     `json:"capacity"`
				RefillRate float64 `json:"refill_rate"`
			}
			if err := json.Unmarshal(bodyBytes, &cfg); err == nil {
				p.limiter.UpdateConfig(cfg.Capacity, cfg.RefillRate)
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusOK)
				w.Write([]byte(`{"status":"success","message":"Config updated successfully"}`))
				return
			}
		}
	}

	// Step 1: Check if IP is blacklisted in Redis (WAF block)
	blacklistKey := fmt.Sprintf("blacklist:%s", ip)
	isBlacklisted, err := p.redisClient.Exists(ctx, blacklistKey).Result()
	if err == nil && isBlacklisted == 1 {
		p.respondAndLog(w, r, http.StatusForbidden, startTime, ip, country, payload, true, "WAF Blacklist")
		return
	}

	// Step 2: Check Rate Limit (Token Bucket Lua script)
	allowed, remainingTokens, err := p.limiter.Allow(ctx, ip)
	if err != nil {
		log.Printf("[Error] Rate limiter error for IP %s: %v", ip, err)
		// Fail-open strategy: allow traffic if rate limiter goes down
	} else if !allowed {
		p.respondAndLog(w, r, http.StatusTooManyRequests, startTime, ip, country, payload, true, "Rate Limit Exceeded")
		return
	}

	// Set custom response headers showing remaining tokens
	w.Header().Set("X-RateLimit-Limit", fmt.Sprintf("%d", p.limiter.capacity))
	w.Header().Set("X-RateLimit-Remaining", fmt.Sprintf("%.2f", remainingTokens))

	// Step 3: Run HTTP traffic capture interceptor
	// Wrap ResponseWriter to intercept status code and bytes written
	rec := &responseRecorder{ResponseWriter: w, status: http.StatusOK}
	
	// Proxy request
	p.reverseProxy.ServeHTTP(rec, r)

	// Step 4: Log successfully completed proxy request
	latency := time.Since(startTime).Milliseconds()
	p.logRequest(r, rec.status, latency, ip, country, payload, false, "", int64(len(rec.body)))
}

type responseRecorder struct {
	http.ResponseWriter
	status int
	body   []byte
}

func (r *responseRecorder) WriteHeader(status int) {
	r.status = status
	r.ResponseWriter.WriteHeader(status)
}

func (r *responseRecorder) Write(b []byte) (int, error) {
	r.body = append(r.body, b...)
	return r.ResponseWriter.Write(b)
}

func (p *Proxy) respondAndLog(w http.ResponseWriter, r *http.Request, status int, startTime time.Time, ip, country, payload string, blocked bool, reason string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)

	var message string
	if status == http.StatusForbidden {
		message = "Forbidden: Request blocked by TinyCloud WAF. IP is blacklisted due to malicious activity detection."
	} else {
		message = "Too Many Requests: Rate limit exceeded. Please back off."
	}

	responseJSON := fmt.Sprintf(`{"error": "%s", "code": %d, "timestamp": "%s"}`, message, status, time.Now().Format(time.RFC3339))
	w.Write([]byte(responseJSON))

	latency := time.Since(startTime).Milliseconds()
	p.logRequest(r, status, latency, ip, country, payload, blocked, reason, int64(len(responseJSON)))
}

func (p *Proxy) logRequest(r *http.Request, status int, latencyMs int64, ip, country, payload string, blocked bool, reason string, bytesSent int64) {
	// Assemble log event
	event := LogEvent{
		Timestamp: time.Now(),
		IP:        ip,
		Method:    r.Method,
		Path:      r.URL.Path,
		UserAgent: r.UserAgent(),
		Payload:   payload,
		Status:    status,
		LatencyMs: latencyMs,
		Country:   country,
		Blocked:   blocked,
		Reason:    reason,
	}

	// Queue logs to Kafka
	p.kafkaProd.QueueLog(event)

	// Stream aggregate metrics immediately to Redis channels for WebSocket broadcast
	ctx := context.Background()
	
	// Increment total request counters
	pipe := p.redisClient.Pipeline()
	pipe.Incr(ctx, "metrics:total_requests")
	if blocked {
		pipe.Incr(ctx, "metrics:blocked_requests")
		pipe.Incr(ctx, fmt.Sprintf("metrics:block_reason:%s", reason))
	} else if status >= 400 {
		pipe.Incr(ctx, "metrics:error_requests")
	} else {
		pipe.Incr(ctx, "metrics:successful_requests")
	}

	// Track dynamic latencies in a Redis list or stream to calculate metrics
	pipe.LPush(ctx, "metrics:latencies", latencyMs)
	pipe.LTrim(ctx, "metrics:latencies", 0, 99) // Keep last 100 values

	// Publish to real-time websocket feed
	rawJSON, _ := json.Marshal(event)
	pipe.Publish(ctx, "telemetry:feed", rawJSON)
	
	_, err := pipe.Exec(ctx)
	if err != nil {
		// Log but don't fail, redis monitoring should be non-intrusive
		// log.Printf("Error piping metrics: %v", err)
	}

	// Simulate geo mapping updates for dashboard heatmap
	p.redisClient.ZIncrBy(ctx, "metrics:geo_distribution", 1, country)
}
