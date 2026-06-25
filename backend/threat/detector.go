package threat

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"regexp"
	"strings"
	"time"

	"tinycloud/gateway"

	"github.com/redis/go-redis/v9"
	"github.com/segmentio/kafka-go"
)

type SecurityAlert struct {
	Timestamp time.Time `json:"timestamp"`
	IP        string    `json:"ip"`
	Country   string    `json:"country"`
	Path      string    `json:"path"`
	Payload   string    `json:"payload"`
	Threat    string    `json:"threat"`
	Action    string    `json:"action"`
}

type Detector struct {
	reader      *kafka.Reader
	redisClient *redis.Client
	sqliRegex   *regexp.Regexp
	pathRegex   *regexp.Regexp
	close       chan struct{}
}

func NewDetector(brokers []string, topic string, rClient *redis.Client) *Detector {
	// Standard rules for common web attacks (refined to avoid false positives on raw JSON quotes)
	sqliPattern := `(?i)(union\s+select|select\s+.*\s+from|insert\s+into|delete\s+from|drop\s+table|alter\s+table|or\s+1\s*=\s*1|and\s+1\s*=\s*1|'\s*(or|and)\s*|"\s*(or|and)\s*|--|;|/\*|\*/)`
	pathPattern := `(?i)(\.\./|\.\.\\|\%2e\%2e\%2f|\%2e\%2e\/|\%2e\%2e\\)`

	r := kafka.NewReader(kafka.ReaderConfig{
		Brokers:  brokers,
		GroupID:  "waf-threat-detector",
		Topic:    topic,
		MinBytes: 10,
		MaxBytes: 10e6, // 10MB
		// Configure commit interval for durability
		CommitInterval: 1 * time.Second,
	})

	return &Detector{
		reader:      r,
		redisClient: rClient,
		sqliRegex:   regexp.MustCompile(sqliPattern),
		pathRegex:   regexp.MustCompile(pathPattern),
		close:       make(chan struct{}),
	}
}

func (d *Detector) Start() {
	log.Println("Starting Threat Detector Service (Consuming from Kafka)...")
	ctx := context.Background()

	for {
		select {
		case <-d.close:
			return
		default:
			msg, err := d.reader.ReadMessage(ctx)
			if err != nil {
				// Avoid logging noise when channel is closed
				select {
				case <-d.close:
					return
				default:
					log.Printf("[Error] Failed to read message from Kafka: %v", err)
					time.Sleep(1 * time.Second) // back off
					continue
				}
			}

			var event gateway.LogEvent
			if err := json.Unmarshal(msg.Value, &event); err != nil {
				log.Printf("[Error] Failed to unmarshal log message: %v", err)
				continue
			}

			log.Printf("[Threat Detector] Consumed log event from Kafka: Path=%s, IP=%s, Blocked=%v, Payload=%s", event.Path, event.IP, event.Blocked, event.Payload)

			// Do not re-evaluate already blocked requests
			if event.Blocked {
				continue
			}

			// Perform Threat analysis
			d.analyze(ctx, event)
		}
	}
}

func (d *Detector) analyze(ctx context.Context, event gateway.LogEvent) {
	// 1. Check for SQL Injection (inspect URL parameters, path, and payload body)
	payloadToScan := strings.ToLower(event.Path + "?" + event.Payload)
	if d.sqliRegex.MatchString(payloadToScan) {
		d.triggerBlock(ctx, event, "SQL Injection Attack", 60*time.Second)
		return
	}

	// 2. Check for Path Traversal
	if d.pathRegex.MatchString(payloadToScan) {
		d.triggerBlock(ctx, event, "Path Traversal Attack", 60*time.Second)
		return
	}

	// 3. Check for Credential Stuffing / Brute Force on login page
	if event.Path == "/api/login" && event.Status == 401 {
		failuresKey := fmt.Sprintf("failures:%s", event.IP)
		
		pipe := d.redisClient.Pipeline()
		pipe.Incr(ctx, failuresKey)
		pipe.Expire(ctx, failuresKey, 10*time.Second) // 10s sliding window
		
		cmds, err := pipe.Exec(ctx)
		if err != nil {
			log.Printf("[Error] Redis pipeline failure: %v", err)
			return
		}
		
		failures := cmds[0].(*redis.IntCmd).Val()
		if failures >= 5 {
			// Blacklist IP for 2 minutes due to brute force
			d.triggerBlock(ctx, event, "Credential Stuffing / Brute Force", 120*time.Second)
		}
	}
}

func (d *Detector) triggerBlock(ctx context.Context, event gateway.LogEvent, threatType string, duration time.Duration) {
	blacklistKey := fmt.Sprintf("blacklist:%s", event.IP)

	log.Printf("[WAF Block] Detected %s from IP %s. Blocking for %v", threatType, event.IP, duration)

	// Block the IP in Redis
	err := d.redisClient.Set(ctx, blacklistKey, "blocked", duration).Err()
	if err != nil {
		log.Printf("[Error] Failed to block IP in Redis: %v", err)
		return
	}

	// Create and broadcast security alert
	alert := SecurityAlert{
		Timestamp: time.Now(),
		IP:        event.IP,
		Country:   event.Country,
		Path:      event.Path,
		Payload:   event.Payload,
		Threat:    threatType,
		Action:    fmt.Sprintf("IP Blacklisted for %v", duration),
	}

	rawJSON, err := json.Marshal(alert)
	if err != nil {
		return
	}

	// Publish to Redis channel for websocket streamer
	pipe := d.redisClient.Pipeline()
	pipe.Publish(ctx, "telemetry:alerts", rawJSON)
	pipe.LPush(ctx, "metrics:alerts_history", rawJSON)
	pipe.LTrim(ctx, "metrics:alerts_history", 0, 19) // Keep last 20 alerts
	pipe.Incr(ctx, "metrics:total_threats_blocked")
	pipe.ZIncrBy(ctx, "metrics:threats_geo_distribution", 1, event.Country)
	_, _ = pipe.Exec(ctx)
}

func (d *Detector) Close() {
	close(d.close)
	if err := d.reader.Close(); err != nil {
		log.Printf("[Error] Error closing Kafka reader: %v", err)
	}
}
